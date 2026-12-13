import { deserializeDatum, resolveDataHash, type BuiltTx, type UTxO } from "@meshsdk/core";
import { encodeUnrugDatum, type CampaignTerms } from "unrug-off-chain";
import {
  ada, amount, builder, checkWallet, contractFor, current, entitlement, newIdentity, paymentKey, payout, ref,
  seedFor, tip, validity, type Campaign, type Position, type Wallet,
} from "./chain";

export type Draft = {
  title: string;
  tx: BuiltTx;
  campaignId: string;
  positionId?: string;
  approval?: "coordinate" | "witness";
  summary: string;
};
type PositionAction = "claim" | "exit" | "settle";
const value = (data: FormData, key: string) => String(data.get(key) ?? "").trim();

function timestamp(data: FormData, field: string) {
  const parsed = Date.parse(value(data, field));
  if (!Number.isSafeInteger(parsed)) throw new Error("Supply all three schedule dates in your local time.");
  return BigInt(parsed);
}

function integer(data: FormData, field: string, label: string) {
  const raw = value(data, field);
  if (!/^\d{1,10}$/.test(raw)) throw new Error(`Enter ${label} as a whole number.`);
  return BigInt(raw);
}

export async function create(wallet: Wallet, data: FormData): Promise<Draft> {
  const address = value(data, "founder");
  if (!address.startsWith("addr_test1")) throw new Error("Enter a testnet founder payout address.");
  const founder = paymentKey(address);
  if (!wallet.keys.has(founder)) throw new Error("Connect the wallet that owns the founder payment address.");
  const terms: CampaignTerms = {
    founder, fundingClose: timestamp(data, "close"), vestingStart: timestamp(data, "start"),
    vestingEnd: timestamp(data, "end"),
    voters: value(data, "voters").split(/[\s,]+/).filter(Boolean).map(paymentKey),
    quorum: integer(data, "quorum", "the quorum"),
    exitDuration: integer(data, "duration", "the exit window in seconds") * 1_000n,
  };
  if (terms.fundingClose > terms.vestingStart || terms.vestingStart >= terms.vestingEnd) {
    throw new Error("Funding must close by vesting start, and vesting must end after it starts.");
  }
  const lovelace = amount(value(data, "config"));
  await checkWallet(wallet);
  const [seed, block] = await Promise.all([seedFor(wallet), tip()]);
  const tx = await contractFor(wallet.api).createCampaign({ seed, terms, lovelace, validity: validity(block, { before: terms.fundingClose }) });
  return { title: "Create campaign", tx, campaignId: newIdentity(seed),
    summary: `Open this campaign for deposits. ${ada(lovelace)} stays locked in the campaign setup and is separate from backer funds.` };
}

async function fresh(wallet: Wallet, campaign: Campaign) {
  await checkWallet(wallet);
  const [state, block] = await Promise.all([current(campaign.datum.id, campaign.utxo), tip()]);
  return { contract: contractFor(wallet.api), state, block };
}

export async function deposit(wallet: Wallet, campaign: Campaign, data: FormData): Promise<Draft> {
  const principal = amount(value(data, "principal"));
  const reserve = amount(value(data, "reserve"));
  const [{ contract, state, block }, seed] = await Promise.all([fresh(wallet, campaign), seedFor(wallet)]);
  const tx = await contract.deposit({
    campaign: state, seed, investor: wallet.key, principal, reserve,
    validity: validity(block, { before: campaign.datum.terms.fundingClose }),
  });
  return { title: "Fund position", tx, campaignId: campaign.datum.id,
    summary: `You deposit ${ada(principal)} and lock a separate ${ada(reserve)} refundable reserve. The reserve is returned when this deposit closes.` };
}

export async function positionAction(
  wallet: Wallet, campaign: Campaign, position: Position, action: PositionAction, data: FormData,
): Promise<Draft> {
  const { terms, status } = campaign.datum;
  if (action === "claim" && !wallet.keys.has(terms.founder)) throw new Error("The founder payment key must sign a vested claim.");
  if (action === "exit" && !wallet.keys.has(position.datum.investor)) throw new Error("The position owner must sign an exit.");
  const [{ contract, state, block }, live] = await Promise.all([
    fresh(wallet, campaign), current(position.datum.id, position.utxo),
  ]);
  const interval = action === "exit" && status.kind === "pendingExit" ? { after: status.snapshot, before: status.deadline }
    : action === "settle" ? { after: status.kind === "accelerated" ? status.deadline : terms.vestingEnd }
    : { after: status.kind === "pendingExit" ? status.snapshot : 0n };
  const args = {
    campaign: state, position: live, founderAddress: payout(terms.founder),
    investorAddress: payout(position.datum.investor), validity: validity(block, interval),
  };
  const claim = action === "claim" ? amount(value(data, "claim")) : 0n;
  const tx = action === "claim" ? await contract.claimVested({ ...args, amount: claim })
    : action === "exit" ? await contract.exitPosition(args) : await contract.settlePosition(args);
  const { datum } = position;
  const exit = status.kind === "pendingExit" ? entitlement(campaign.datum, datum, status.snapshot) : null;
  const summary = action === "claim" ? `The founder claims ${ada(claim)} in vested funds. The rest stays locked.`
    : action === "exit" && exit ? `You get back ${ada(exit.unvested)} in unvested funds plus your ${ada(datum.reserve)} reserve. The founder is owed ${ada(exit.unpaid)} in unpaid vested funds.`
    : `The founder receives ${ada(datum.principal - datum.claimed)} in remaining funds and the backer gets their ${ada(datum.reserve)} reserve back.`;
  return {
    title: { claim: "Claim vested principal", exit: "Exit position", settle: "Settle position" }[action],
    tx, campaignId: campaign.datum.id, positionId: position.datum.id, summary,
  };
}

export async function activate(wallet: Wallet, campaign: Campaign): Promise<Draft> {
  const { status, id } = campaign.datum;
  if (status.kind !== "pendingExit") throw new Error("This campaign has no pending acceleration.");
  const { contract, state, block } = await fresh(wallet, campaign);
  const tx = await contract.activateAcceleration({ campaign: state, validity: validity(block, { after: status.deadline }) });
  return { title: "Activate acceleration", tx, campaignId: id,
    summary: "The exit window has closed. Activation makes final payouts available; it doesn’t pay out any deposit by itself." };
}

export async function approve(wallet: Wallet, campaign: Campaign, data: FormData): Promise<Draft> {
  const voters = data.getAll("voter").map(String);
  if (voters.length !== Number(campaign.datum.terms.quorum)) throw new Error("Select exactly the number of distinct voters required by quorum.");
  const { contract, state, block } = await fresh(wallet, campaign);
  const { fundingClose, vestingEnd } = campaign.datum.terms;
  const tx = await contract.approveAcceleration({ campaign: state, voters, validity: validity(block, {
    after: fundingClose, before: vestingEnd, seconds: 113,
  }) });
  return { title: "Coordinate acceleration approval", tx, campaignId: campaign.datum.id, approval: "coordinate",
    summary: approvalSummary(campaign) };
}

function approvalSummary(campaign: Campaign) {
  return `Approval freezes vesting and opens a ${campaign.datum.terms.exitDuration / 1000n}-second window for backers to reclaim unvested funds. No funds are paid out by this approval.`;
}

function sameRef(input: BuiltTx["inputs"][number], state: UTxO) {
  return input.txHash === state.input.txHash && input.outputIndex === state.input.outputIndex;
}

export async function importApproval(wallet: Wallet, campaign: Campaign, data: FormData): Promise<Draft> {
  const cbor = value(data, "unsigned");
  if (!/^(?:[a-f0-9]{2}){1,16384}$/i.test(cbor)) throw new Error("Paste the unsigned transaction CBOR from the coordinator.");
  const { contract, state, block } = await fresh(wallet, campaign);
  const tx = await builder.fromCbor(cbor, { knownUtxos: [state] });
  const { terms, status, id } = campaign.datum;
  const { address } = contract.getScripts();
  const result = tx.outputs.filter((output) => output.address === address);
  const { invalidBefore, invalidHereafter } = tx.validity ?? {};
  if (status.kind !== "original" || invalidBefore === undefined || invalidHereafter === undefined) {
    throw new Error("The campaign or imported approval has no valid approval window.");
  }
  const { lower, upper } = contract.validityTimes({ invalidBefore, invalidHereafter });
  const redeemer = tx.redeemers[0];
  const dataValue = redeemer && deserializeDatum<{ constructor: number | bigint; fields: unknown[] }>(redeemer.data);
  const guards = tx.signers.keys.filter((key) => key.roles.includes("guard"));
  const myKeys = tx.signers.keys.filter((key) => wallet.keys.has(key.keyHash));
  if (
    lower < terms.fundingClose || upper >= terms.vestingEnd ||
    upper <= BigInt(Math.max(block.time * 1_000, block.observed)) ||
    tx.redeemers.length !== 1 || redeemer.tag !== "SPEND" || !dataValue ||
    Number(dataValue.constructor) !== 0 || dataValue.fields.length !== 0 ||
    !tx.inputs[redeemer.index] || !sameRef(tx.inputs[redeemer.index], state) ||
    result.length !== 1 || guards.length !== Number(terms.quorum) || !guards.every((key) => terms.voters.includes(key.keyHash)) ||
    !myKeys.length || !myKeys.every((key) => key.roles.length === 1 && key.roles[0] === "guard")
  ) {
    throw new Error("The transaction is expired, is not this campaign’s approval, or asks your voter wallet to sign for a second role. Use the coordinator view for the fee-payer wallet.");
  }
  const next = contract.readState(result[0]);
  const expected = { ...campaign.datum, status: { kind: "pendingExit" as const, snapshot: upper, deadline: upper + terms.exitDuration } };
  if (next.lovelace !== contract.readState(state).lovelace ||
    resolveDataHash(encodeUnrugDatum(next.datum)) !== resolveDataHash(encodeUnrugDatum(expected))) {
    throw new Error("The proposed config changes the original campaign terms or reserve.");
  }
  return { title: "Review voter approval", tx, campaignId: id, approval: "witness", summary: approvalSummary(campaign) };
}
