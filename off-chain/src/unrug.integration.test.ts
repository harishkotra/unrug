import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { deserializeAddress, MeshWallet, YaciProvider, type BuiltTx, type UTxO } from "@meshsdk/core";
import { config as loadDotenv } from "dotenv";
import { expect, it } from "vitest";
import type { Blueprint } from "./contract.js";
import { resolveNetwork } from "./node.js";
import { UnrugContract } from "./unrug.js";
import { deriveUnrugIdentity, type CampaignStatus, type CampaignTerms } from "./unrug-data.js";

// Public BIP-39 test vectors, for the loopback devnet faucet only.
const fixtures = {
  founder: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
  minority: "legal winner thank year wave sausage worth useful legal winner thank yellow",
  remaining: "letter advice cage absurd amount doctor acoustic avoid letter advice cage above",
  keeper: "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong",
};

function localUrl(value: string, name: string): string {
  if (!value) throw new Error(`${name} must be set for the Unrug lifecycle test`);
  const url = new URL(value);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error(`${name} must point to a loopback Yaci endpoint`);
  }
  return url.href;
}

async function eventually<T>(label: string, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 90_000;
  let lastError: unknown;
  do {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await wait(500);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`, { cause: lastError });
}

function seconds(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 45 || value > 180) {
    throw new Error(`${name} must be an integer between 45 and 180 seconds`);
  }
  return value;
}

function ada(utxo: UTxO): bigint {
  return BigInt(utxo.output.amount.find(({ unit }) => unit === "lovelace")?.quantity ?? 0);
}

it.runIf(process.env.UNRUG_LIFECYCLE === "1" || Boolean(process.env.UNRUG_LIFECYCLE_RESULT))(
  "runs the Unrug campaign lifecycle on local Yaci",
  async () => {
    loadDotenv({ path: new URL("../../.env", import.meta.url) });
    const indexerUrl = localUrl(process.env.INDEXER_URL?.trim() || "", "INDEXER_URL");
    const adminUrl = localUrl(process.env.YACI_ADMIN_URL?.trim() || "http://localhost:10000", "YACI_ADMIN_URL");
    const fundingMs = seconds("UNRUG_FUNDING_SECONDS", 75) * 1000;
    const exitMs = seconds("UNRUG_EXIT_SECONDS", 75) * 1000;
    const blueprint = JSON.parse(
      readFileSync(new URL("../../blueprint/plutus.json", import.meta.url), "utf8"),
    ) as Blueprint;
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const network = await resolveNetwork({
      network: "preview", networkId: 0, mnemonic: fixtures.keeper.split(" "),
      provider: { kind: "yaci", url: indexerUrl, adminUrl },
    }, provider);

    async function participant(fixture: string) {
      const wallet = new MeshWallet({
        networkId: 0, fetcher: provider, submitter: provider,
        key: { type: "mnemonic", words: fixture.split(" ") },
      });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      const keyHash = deserializeAddress(address).pubKeyHash;
      // Sequential faucet requests avoid racing the faucet's own funding input.
      await provider.addressTopup(address, "10");
      await provider.addressTopup(address, "200");
      const seed = await eventually(`faucet funding for ${address}`, async () => {
        const utxos = await provider.fetchAddressUTxOs(address);
        return utxos.length >= 2 ? utxos.find((utxo) => ada(utxo) === 200_000_000n) : undefined;
      });
      return { address, keyHash, wallet, seed, contract: new UnrugContract({ provider, network, wallet, blueprint }) };
    }

    const founder = await participant(fixtures.founder);
    const minority = await participant(fixtures.minority);
    const remaining = await participant(fixtures.remaining);
    const keeper = await participant(fixtures.keeper);
    expect(new Set([founder.keyHash, minority.keyHash, remaining.keyHash, keeper.keyHash]).size).toBe(4);
    const { contract } = keeper;
    const { address: scriptAddress, policyId } = contract.getScripts();
    const tip = async () => {
      const slot = Number((await provider.get("blocks/latest"))?.slot);
      if (!Number.isSafeInteger(slot) || slot < 0) throw new Error("Yaci returned no valid tip slot");
      return slot;
    };
    const range = (slot: number, width = 20) => ({ invalidBefore: slot, invalidHereafter: slot + width });
    const time = (slot: number) => contract.validityTimes(range(slot)).lower;
    const waitUntil = (target: bigint) => eventually(`chain time ${target}`, async () => {
      const slot = await tip();
      return time(slot) >= target ? slot : undefined;
    });
    // Wait in two bounded steps when a configured schedule exceeds the polling budget.
    async function reach(target: bigint) {
      while (target - time(await tip()) > 60_000n) {
        await waitUntil(time(await tip()) + 60_000n);
      }
      return waitUntil(target);
    }
    const pos = (utxo: UTxO) => {
      const state = contract.readState(utxo);
      if (state.datum.kind !== "position") throw new Error("Expected a position");
      return state.datum;
    };
    const find = (id: string, hash: string) => eventually(`state ${id} from ${hash}`, async () => {
      const state = await contract.findState(id);
      return state?.input.txHash === hash ? state : undefined;
    });

    async function confirm(label: string, tx: BuiltTx) {
      const bytes = tx.signedTx;
      if (!bytes) throw new Error(`${label}: missing signatures`);
      await tx.submit();
      const hash = tx.txHash;
      const utxos = await eventually(`${label} ${hash}`, async () => {
        const outputs = await provider.fetchUTxOs(hash);
        return outputs.length ? outputs : undefined;
      });
      console.info(`${label}: ${hash} ${bytes.length / 2} bytes, exUnits=${JSON.stringify(
        tx.exUnits, (_, value) => typeof value === "bigint" ? value.toString() : value,
      )}`);
      return utxos;
    }
    async function submit(label: string, tx: BuiltTx) {
      await tx.sign({ partial: false });
      return confirm(label, tx);
    }
    function payout(tx: BuiltTx, outputs: UTxO[], address: string, amount: bigint, payer: string) {
      const received = outputs.filter((utxo) => utxo.output.address === address)
        .reduce((sum, utxo) => sum + ada(utxo), 0n);
      const spent = tx.inputs.filter((utxo) => utxo.address === address)
        .reduce((sum, utxo) => sum + utxo.value.lovelace, 0n);
      expect(received - spent + (address === payer ? tx.fee : 0n)).toBe(amount);
    }
    async function closed(tx: BuiltTx, id: string, outputs: UTxO[]) {
      expect(tx.prototype.body.mint).toEqual({ [policyId]: { [id]: "-1" } });
      expect(outputs.some(({ output }) => output.address === scriptAddress ||
        output.amount.some(({ unit }) => unit === policyId + id))).toBe(false);
      await eventually(`spent position ${id}`, async () => (await contract.findState(id)) ? undefined : true);
    }

    const startSlot = await tip();
    const fundingClose = time(startSlot) + BigInt(fundingMs);
    const terms: CampaignTerms = {
      founder: founder.keyHash, fundingClose, vestingStart: fundingClose,
      vestingEnd: fundingClose + 600_000n, voters: [founder.keyHash, remaining.keyHash],
      quorum: 2n, exitDuration: BigInt(exitMs),
    };
    const configAda = 5_000_000n;
    const reserve = 5_000_000n;
    const principal = 120_000_001n;
    const create = await founder.contract.createCampaign({
      seed: founder.seed, terms, lovelace: configAda, validity: range(startSlot),
    });
    const campaignId = deriveUnrugIdentity(founder.seed.input);
    await submit("create campaign", create);
    const original = await find(campaignId, create.txHash);
    const campaignState = (status: CampaignStatus) => ({
      lovelace: configAda, datum: { kind: "campaign", id: campaignId, terms, status },
    });
    expect(contract.readState(original)).toEqual(campaignState({ kind: "original" }));

    async function deposit(investor: typeof minority) {
      const id = deriveUnrugIdentity({
        txHash: investor.seed.input.txHash, outputIndex: investor.seed.input.outputIndex,
      });
      const tx = await investor.contract.deposit({
        campaign: original, seed: investor.seed, investor: investor.keyHash,
        principal, reserve, validity: range(await tip()),
      });
      await submit("deposit", tx);
      const utxo = await find(id, tx.txHash);
      expect(contract.readState(utxo)).toEqual({
        lovelace: principal + reserve,
        datum: { kind: "position", campaignId, id, investor: investor.keyHash, principal, reserve, claimed: 0n },
      });
      return { id, utxo };
    }
    const exiting = await deposit(minority);
    const staying = await deposit(remaining);
    expect(exiting.id).not.toBe(staying.id);

    const amount = 3_000_000n;
    const claimSlot = await reach(terms.vestingStart + 20_000n);
    const claim = await founder.contract.claimVested({
      campaign: original, position: exiting.utxo, founderAddress: founder.address, amount, validity: range(claimSlot),
    });
    payout(claim, await submit("partial founder claim", claim), founder.address, amount, founder.address);
    const claimed = await find(exiting.id, claim.txHash);
    expect(contract.readState(claimed)).toEqual({
      lovelace: principal - amount + reserve, datum: { ...pos(exiting.utxo), claimed: amount },
    });
    expect((await find(staying.id, staying.utxo.input.txHash)).input).toEqual(staying.utxo.input);

    // This otherwise valid claim references the original config. Approval
    // consumes that config but neither its position nor founder fee inputs.
    const staleValidity = range(await tip(), 100);
    const staleClaim = await founder.contract.claimVested({
      campaign: original, position: staying.utxo, founderAddress: founder.address,
      amount, validity: staleValidity,
    });
    await staleClaim.sign({ partial: false });
    const approvalValidity = range(await tip());
    const approve = await contract.approveAcceleration({ campaign: original, voters: terms.voters, validity: approvalValidity });
    await approve.sign({ signers: [keeper.wallet, founder.wallet], partial: true });
    expect(approve.missing.map(({ keyHash }) => keyHash)).toEqual([remaining.keyHash]);
    await approve.sign({ signers: remaining.wallet, partial: false });
    await confirm("approve acceleration", approve);
    const pending = await find(campaignId, approve.txHash);
    const snapshot = contract.validityTimes(approvalValidity).upper;
    const deadline = snapshot + terms.exitDuration;
    expect(contract.readState(pending)).toEqual(campaignState({ kind: "pendingExit", snapshot, deadline }));
    const staleBytes = staleClaim.signedTx;
    if (!staleBytes) throw new Error("Stale transaction is missing signatures");
    expect(await tip()).toBeLessThan(staleValidity.invalidHereafter);
    // YaciProvider may throw a serialized response body rather than an Error.
    const rejection = await provider.submitTx(staleBytes).then(() => "", String);
    expect(rejection).toMatch(/BadInputsUTxO|unknown (transaction )?input/i);

    const exitSlot = await reach(snapshot);
    // The Aiken activation_cannot_straddle_deadline test also checks rejection
    // in the validator, bypassing this off-chain time guard.
    await expect(contract.activateAcceleration({ campaign: pending, validity: range(exitSlot) }))
      .rejects.toThrow("Activation requires an expired exit window");
    const exit = await minority.contract.exitPosition({
      campaign: pending, position: claimed, founderAddress: founder.address,
      investorAddress: minority.address, validity: range(exitSlot),
    });
    const exitOutputs = await submit("minority exit", exit);
    const frozen = principal * (snapshot - terms.vestingStart) / (terms.vestingEnd - terms.vestingStart);
    payout(exit, exitOutputs, founder.address, frozen - amount, minority.address);
    payout(exit, exitOutputs, minority.address, principal - frozen + reserve, minority.address);
    await closed(exit, exiting.id, exitOutputs);
    const stillLocked = await find(staying.id, staying.utxo.input.txHash);
    expect(contract.readState(stillLocked).lovelace).toBe(principal + reserve);

    const activate = await contract.activateAcceleration({ campaign: pending, validity: range(await reach(deadline)) });
    await submit("activate acceleration", activate);
    const accelerated = await find(campaignId, activate.txHash);
    expect(contract.readState(accelerated)).toEqual(campaignState({ kind: "accelerated", snapshot, deadline }));

    const settle = await contract.settlePosition({
      campaign: accelerated, position: stillLocked, founderAddress: founder.address,
      investorAddress: remaining.address, validity: range(await tip()),
    });
    const settleOutputs = await submit("settle remaining position", settle);
    payout(settle, settleOutputs, founder.address, principal, keeper.address);
    payout(settle, settleOutputs, remaining.address, reserve, keeper.address);
    await closed(settle, staying.id, settleOutputs);
    expect((await contract.findState(campaignId))?.input).toEqual(accelerated.input);

    const resultPath = process.env.UNRUG_LIFECYCLE_RESULT;
    if (resultPath) writeFileSync(resultPath, `${settle.txHash}\n`);
  },
  720_000,
);
