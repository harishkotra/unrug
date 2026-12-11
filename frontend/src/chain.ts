import {
  BlockfrostProvider, BrowserWallet, TxBuilder, deserializeAddress, pubKeyAddress,
  serializeAddressObj, type Asset, type UTxO,
} from "@meshsdk/core";
import {
  UnrugContract, deriveUnrugIdentity, vestedPrincipal, type CampaignDatum,
  type PositionDatum, type UnrugUtxo, type UnrugValidity,
} from "unrug-off-chain";

const endpoint = new URL("/api/preprod/", location.origin).href;
const network = "preprod";
const coin = 1_000_000n;
export const hashPattern = /^[a-f0-9]{64}$/i;
const keyPattern = /^[a-f0-9]{56}$/i;
export const explorer = (hash: string) => `https://preprod.cardanoscan.io/transaction/${hash}`;
export const short = (id: string) => `${id.slice(0, 10)}…${id.slice(-6)}`;
export const date = (time: bigint | number) => new Date(Number(time)).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" });

export function ada(amount: bigint) {
  const fraction = (amount % coin).toString().padStart(6, "0").replace(/0+$/, "");
  return `${(amount / coin).toLocaleString("en-US")}${fraction ? `.${fraction}` : ""} ADA`;
}

export function amount(text: string) {
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(text)) throw new Error("Enter a positive ADA amount with up to six decimal places.");
  const [whole, fraction = ""] = text.split(".");
  const value = BigInt(whole) * coin + BigInt(fraction.padEnd(6, "0"));
  if (!value) throw new Error("The ADA amount must be greater than zero.");
  return value;
}

export function paymentKey(value: string) {
  if (keyPattern.test(value)) return value.toLowerCase();
  if (!value.startsWith("addr_test1")) throw new Error("Enter a testnet payment address or a 56-character payment key hash.");
  const key = deserializeAddress(value).pubKeyHash;
  if (!key) throw new Error("Use a key-controlled payment address.");
  return key;
}

export const payout = (key: string) => serializeAddressObj(pubKeyAddress(key), 0);
export const ref = (utxo: UTxO) => `${utxo.input.txHash}#${utxo.input.outputIndex}`;

export class ProviderError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function query<T>(path: string): Promise<T> {
  const response = await fetch(`${endpoint}${path}`, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) {
    const message = response.status === 401 || response.status === 403
      ? "Preprod provider rejected the credentials. Check DEMETER_BLOCKFROST_URL or BLOCKFROST_PROJECT_ID in frontend/.env.local and restart."
      : `Preprod provider request failed (${response.status}). Refresh to retry.`;
    throw new ProviderError(response.status, message);
  }
  return response.json();
}

type IndexedOutput = {
  tx_hash?: string; output_index: number; address: string; amount: Asset[];
  data_hash?: string; inline_datum?: string; reference?: boolean; collateral?: boolean;
};

function asUtxo(output: IndexedOutput, hash: string): UTxO {
  return {
    input: { txHash: hash, outputIndex: output.output_index },
    output: { address: output.address, amount: output.amount, dataHash: output.data_hash, plutusData: output.inline_datum },
  };
}

class PreprodProvider extends BlockfrostProvider {
  // Surface provider failures instead of interpreting them as an empty campaign list.
  override async fetchAddressUTxOs(address: string, unit?: string) {
    const results: UTxO[] = [];
    for (let page = 1; ; page++) {
      const rows = await query<IndexedOutput[]>(`addresses/${address}/utxos${unit ? `/${unit}` : ""}?page=${page}&count=100`)
        .catch((error) => {
          if (error instanceof ProviderError && error.status === 404 && page === 1) return [];
          throw error;
        });
      for (const row of rows) if (row.tx_hash) results.push(asUtxo(row, row.tx_hash));
      if (rows.length < 100) return results;
    }
  }
}

export const provider = new PreprodProvider(endpoint);
export const builder = new TxBuilder({ network, provider });
export const contractFor = (wallet: BrowserWallet) => new UnrugContract({ provider, network, wallet });
const reader = new UnrugContract({
  provider, network, wallet: { async getChangeAddress() { throw new Error("Connect a wallet to build a transaction."); } },
});

type State<T> = { utxo: UTxO; datum: T };
export type Campaign = State<CampaignDatum>;
export type Position = State<PositionDatum>;

export function protocolDatum(utxo: UnrugUtxo) {
  try { return reader.readState(utxo).datum; } catch { return undefined; }
}

export async function tip() {
  const block = await query<{ time: number; slot: number; height: number }>("blocks/latest");
  if (!Number.isSafeInteger(block.slot) || !Number.isSafeInteger(block.time) || !Number.isSafeInteger(block.height)) {
    throw new Error("The provider did not return a usable Preprod block tip.");
  }
  return { ...block, observed: Date.now() };
}

export type Tip = Awaited<ReturnType<typeof tip>>;
export function chainTime(block: Tip) {
  const time = block.time * 1_000;
  return Math.max(time, Math.min(block.observed, time + 90_000)) + Math.max(0, Date.now() - block.observed);
}

export function validity(block: Tip, { after = 0n, before, seconds = 75 }:
  { after?: bigint; before?: bigint; seconds?: number } = {}): UnrugValidity {
  const now = chainTime(block);
  if (Date.now() - block.time * 1_000 > 180_000) throw new Error("The indexed tip is too old for a reliable transaction window. Refresh and try again.");
  const invalidBefore = Math.max(block.slot, builder.slotAt(now - 4_000), after ? builder.slotAt(after, "up") : block.slot);
  const invalidHereafter = Math.min(builder.slotAt(now + seconds * 1_000),
    before === undefined ? Infinity : builder.slotAt(before - 1n));
  if (invalidBefore > builder.slotAt(now) || invalidHereafter - invalidBefore < 3 || builder.timeAt(invalidHereafter) <= now) {
    throw new Error("There is not enough time to build and submit this transaction within the protocol window.");
  }
  return { invalidBefore, invalidHereafter };
}

export async function discover() {
  const scripts = reader.getScripts();
  const [block, outputs] = await Promise.all([tip(), provider.fetchAddressUTxOs(scripts.address)]);
  const campaigns: Campaign[] = [];
  const positions: Position[] = [];
  for (const utxo of outputs) {
    const datum = protocolDatum(utxo);
    if (datum?.kind === "campaign") campaigns.push({ utxo, datum });
    if (datum?.kind === "position") positions.push({ utxo, datum });
  }
  campaigns.sort((a, b) => Number(b.datum.terms.fundingClose - a.datum.terms.fundingClose));
  return { scripts, block, campaigns, positions };
}

export async function current(id: string, expected?: UTxO) {
  const state = await reader.findState(id);
  if (!state || (expected && ref(state) !== ref(expected))) {
    throw new Error("This on-chain output changed or was spent. Refresh the campaign and build a new transaction.");
  }
  return state;
}

export function entitlement(campaign: CampaignDatum, position: PositionDatum, time: bigint) {
  const { status, terms } = campaign;
  const vested = status.kind === "accelerated" ? position.principal :
    vestedPrincipal(position.principal, terms, status.kind === "pendingExit" ? status.snapshot : time);
  const unpaid = vested > position.claimed ? vested - position.claimed : 0n;
  return { vested, unpaid, unvested: position.principal - vested, locked: position.principal - position.claimed };
}

export type Wallet = Awaited<ReturnType<typeof connect>>;
export async function connect(id: string, name: string) {
  const api = await BrowserWallet.enable(id);
  if (await api.getNetworkId() !== 0) throw new Error("Switch your wallet to Cardano Preprod and reconnect.");
  const [address, used, unused] = await Promise.all([api.getChangeAddress(), api.getUsedAddresses(), api.getUnusedAddresses()]);
  const key = paymentKey(address);
  const keys = new Set([address, ...used, ...unused].map((account) => deserializeAddress(account).pubKeyHash).filter(Boolean));
  return { api, name, address, key, keys };
}

export async function checkWallet(wallet: Wallet) {
  if (await wallet.api.getNetworkId() !== 0 || await wallet.api.getChangeAddress() !== wallet.address) {
    throw new Error("The wallet network or account changed. Reconnect before continuing.");
  }
}

export async function seedFor(wallet: Wallet) {
  const utxos = await wallet.api.getUtxos();
  const collateral = new Set((await wallet.api.getCollateral().catch(() => [])).map(ref));
  const balance = (utxo: UTxO) => BigInt(utxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? 0);
  const candidates = utxos.filter((utxo) => !collateral.has(ref(utxo)) && utxo.output.amount.length === 1 &&
    wallet.keys.has(deserializeAddress(utxo.output.address).pubKeyHash));
  candidates.sort((a, b) => balance(a) > balance(b) ? -1 : balance(a) < balance(b) ? 1 : 0);
  if (!candidates.length) throw new Error("No spendable ADA-only seed outside designated collateral. Fund the wallet or split your test ADA into separate outputs.");
  return candidates[0];
}

export const newIdentity = (utxo: UTxO) => deriveUnrugIdentity(utxo.input);

export async function txConfirmation(hash: string) {
  try {
    return await query<{ block: string; block_height: number; valid_contract: boolean }>(`txs/${hash}`);
  } catch (error) {
    if (error instanceof ProviderError && error.status === 404) return null;
    throw error;
  }
}

export async function campaignHistory(campaign: CampaignDatum, address: string) {
  const limit = 30;
  const transactions = await query<{ tx_hash: string; block_time: number }[]>(`addresses/${address}/transactions?order=desc&count=${limit}`);
  const principal = new Map<string, bigint>();
  const payouts: { hash: string; time: number; amount: bigint; kind: string }[] = [];
  for (let i = 0; i < transactions.length; i += 5) {
    await Promise.all(transactions.slice(i, i + 5).map(async ({ tx_hash: hash, block_time: time }) => {
      const { inputs, outputs } = await query<{ inputs: IndexedOutput[]; outputs: IndexedOutput[] }>(`txs/${hash}/utxos`);
      const datumAt = (row: IndexedOutput) => row.address === address && !row.collateral
        ? protocolDatum(asUtxo(row, row.tx_hash ?? hash)) : undefined;
      const before = inputs.filter((row) => !row.reference).map(datumAt)
        .find((datum): datum is PositionDatum => datum?.kind === "position" && datum.campaignId === campaign.id);
      const after = outputs.map(datumAt)
        .find((datum): datum is PositionDatum => datum?.kind === "position" && datum.campaignId === campaign.id);
      if (after) principal.set(after.id, after.principal);
      if (!before || (await txConfirmation(hash))?.valid_contract !== true) return;
      principal.set(before.id, before.principal);
      const config = inputs.filter((row) => row.reference).map(datumAt)
        .find((datum): datum is CampaignDatum => datum?.kind === "campaign" && datum.id === campaign.id);
      if (!after && !config) return;
      const isExit = !after && config?.status.kind === "pendingExit";
      const paid = after ? after.claimed - before.claimed : isExit
        ? entitlement(config, before, 0n).unpaid : before.principal - before.claimed;
      payouts.push({ hash, time, amount: paid, kind: after ? "Vested claim" : isExit ? "Investor exit" : "Settlement" });
    }));
  }
  return { principal, payouts: payouts.sort((a, b) => b.time - a.time) };
}

export function message(error: unknown) {
  if (typeof error === "object" && error !== null) {
    const value = error as { code?: unknown; info?: unknown; message?: unknown };
    const detail = String(value.info ?? value.message ?? "Unexpected wallet or provider error.");
    if (value.code === -4) return "Your wallet account changed. Reconnect and try again.";
    if (/declined|reject.*user|user.*reject|SIGN_DECLINED/i.test(detail)) return "The wallet request was declined. You can retry from the review.";
    if (/insufficient|cannot (cover|balance)|not enough|CHANGE_SHORTFALL/i.test(detail)) return `${detail} Check your test ADA balance, fees and collateral.`;
    if (/BadInputs|unknown transaction input|UTXO_NOT_FOUND/i.test(detail)) return "An input was spent or is not yet indexed. Refresh and build a new transaction.";
    return detail;
  }
  return String(error);
}
