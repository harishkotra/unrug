import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import {
  applyCborEncoding,
  deserializeAddress,
  guard,
  mConStr0,
  MeshWallet,
  output,
  slotToBeginUnixTime,
  spend,
  TxBuilder,
  validity,
  YaciProvider,
} from "@meshsdk/core";
import { config as loadDotenv } from "dotenv";
import { expect, it } from "vitest";
import { findValidator, type Blueprint } from "./contract.js";
import { resolveNetwork } from "./node.js";

async function indexed<T>(read: () => Promise<T[]>): Promise<T[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const values = await read();
      if (values.length > 0) return values;
    } catch (error) {
      lastError = error;
    }
    await wait(1000);
  }
  throw new Error("Timed out waiting for Yaci to index transaction outputs", {
    cause: lastError,
  });
}

async function newWallet(provider: YaciProvider) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : brewed.split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, words, address, keyHash: deserializeAddress(address).pubKeyHash };
}

it.runIf(process.env.UNRUG_VESTING_SPIKE === "1")(
  "settles an ADA-only position at the library-backed vested amount on Yaci",
  async () => {
    loadDotenv({ path: new URL("../../.env", import.meta.url) });
    const indexerUrl = process.env.INDEXER_URL?.trim();
    if (!indexerUrl) throw new Error("Start the local Yaci devnet to set INDEXER_URL.");
    const adminUrl = process.env.YACI_ADMIN_URL?.trim() || "http://localhost:10000";
    let blueprint: Blueprint;
    try {
      blueprint = JSON.parse(
        readFileSync(new URL("../../blueprint/plutus.json", import.meta.url), "utf8"),
      ) as Blueprint;
    } catch (error) {
      throw new Error("Build the on-chain component to produce blueprint/plutus.json.", {
        cause: error,
      });
    }

    const script = {
      code: applyCborEncoding(findValidator(blueprint, "vesting_spike.spend")),
      version: "V3",
    } as const;
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const payer = await newWallet(provider);
    const beneficiary = await newWallet(provider);
    const refund = await newWallet(provider);
    await provider.addressTopup(payer.address, "10"); // ADA for collateral
    await provider.addressTopup(payer.address, "100"); // ADA for principal and fees
    await indexed(async () => {
      const funding = await provider.fetchAddressUTxOs(payer.address);
      return funding.length >= 2 ? funding : [];
    });

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: payer.words,
      },
      provider,
    );
    const builder = new TxBuilder({ network, provider });
    const scriptAddress = builder.scriptAddress(script);
    const tip = await provider.get("blocks/latest");
    const lowerSlot = Number(tip?.slot);
    expect(Number.isSafeInteger(lowerSlot) && lowerSlot >= 0).toBe(true);
    const midpoint = slotToBeginUnixTime(lowerSlot, builder.network.slotConfig);
    const principal = 20_000_001n;
    const lock = await builder.build(
      output({
        address: scriptAddress,
        value: { lovelace: principal },
        datum: {
          type: "inline",
          data: mConStr0([
            payer.keyHash,
            beneficiary.keyHash,
            refund.keyHash,
            midpoint - 600_000,
            midpoint + 600_000,
          ]),
        },
      }),
      { payer: payer.wallet },
    );
    await lock.sign();
    await lock.submit();
    const locked = (await indexed(() => provider.fetchUTxOs(lock.txHash))).find(
      (utxo) => utxo.output.address === scriptAddress && utxo.output.plutusData,
    );
    if (!locked) throw new Error(`No inline-datum position in ${lock.txHash}`);

    // The ledger lower bound maps to the midpoint: the odd lovelace rounds down.
    const vested = 10_000_000n;
    const remainder = 10_000_001n;
    const settle = await builder.build(
      [
        spend.plutus({ utxo: locked, script, redeemer: { data: mConStr0([]) } }),
        guard.pubKey({ keyHash: payer.keyHash }),
        validity({
          invalidBefore: lowerSlot,
          until: midpoint + 180_000,
        }),
        output({ address: beneficiary.address, value: { lovelace: vested } }),
        output({ address: refund.address, value: { lovelace: remainder } }),
      ],
      { payer: payer.wallet },
    );
    await settle.sign();
    await settle.submit();

    const outputs = await indexed(() => provider.fetchUTxOs(settle.txHash));
    for (const [address, amount] of [
      [beneficiary.address, vested],
      [refund.address, remainder],
    ] as const) {
      const received = outputs.filter((utxo) => utxo.output.address === address);
      const amounts = received.map((utxo) =>
        utxo.output.amount.map(({ unit, quantity }) => ({ unit, quantity })),
      );
      expect(amounts).toEqual([
        [{ unit: "lovelace", quantity: amount.toString() }],
      ]);
    }
    expect(outputs.some((utxo) => utxo.output.address === scriptAddress)).toBe(false);
    console.info(`Vesting spike confirmed: lock=${lock.txHash} settle=${settle.txHash}`);
  },
  240_000,
);
