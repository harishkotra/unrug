import {
  applyCborEncoding,
  deserializeAddress,
  guard,
  minCoin,
  mint,
  output,
  referenceInput,
  resolveScriptHash,
  spend,
  toUtxo,
  TxBuilder,
  validity,
  type BuiltTx,
  type NetworkInput,
  type TxWallet,
  type Utxo,
  type UTxO,
} from "@meshsdk/core";
import { bundledBlueprint, findValidator, LANGUAGE_VERSION, type Blueprint, type GiftCardProvider } from "./contract.js";
import {
  decodeUnrugDatum,
  deriveUnrugIdentity,
  encodeUnrugDatum,
  encodeUnrugMintAction,
  encodeUnrugSpendAction,
  requireUnrug,
  validateCampaignTerms,
  vestedPrincipal,
  type CampaignTerms,
  type PositionDatum,
  type UnrugDatum,
  type UnrugSpendAction,
} from "./unrug-data.js";

export type UnrugContractInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  blueprint?: Blueprint | null;
};

/** Inclusive start slot and exclusive end slot, on the builder's network. */
export type UnrugValidity = { invalidBefore: number; invalidHereafter: number };
/** A provider output or a Mesh builder output. */
export type UnrugUtxo = UTxO | Utxo;
type TimedAction = { validity: UnrugValidity };
type CampaignAction = TimedAction & { campaign: UnrugUtxo };
type PositionAction = CampaignAction & { position: UnrugUtxo };

export type CreateCampaignInput = TimedAction & {
  seed: UnrugUtxo;
  terms: CampaignTerms;
  lovelace: bigint;
};

export type DepositInput = CampaignAction & {
  seed: UnrugUtxo;
  investor: string;
  principal: bigint;
  reserve: bigint;
};

export type ApproveAccelerationInput = CampaignAction & { voters: readonly string[] };
export type ActivateAccelerationInput = CampaignAction;
export type ClaimVestedInput = PositionAction & { amount: bigint; founderAddress: string };
export type ExitPositionInput = PositionAction & {
  founderAddress: string;
  investorAddress: string;
};
export type SettlePositionInput = ExitPositionInput;

/** Builds unsigned transactions. Supply fresh UTxOs and sign with the wallets required by each action. */
export class UnrugContract {
  private readonly builder: TxBuilder;
  private readonly blueprint: Blueprint | null;

  constructor(private readonly input: UnrugContractInput) {
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.blueprint = input.blueprint === undefined ? bundledBlueprint : input.blueprint;
  }

  getScripts() {
    requireUnrug(
      this.blueprint,
      "No Unrug blueprint is available. Build on-chain and rebundle off-chain, or pass the blueprint explicitly.",
    );
    const mintCode = findValidator(this.blueprint, "unrug.mint");
    const spendCode = findValidator(this.blueprint, "unrug.spend");
    requireUnrug(mintCode === spendCode, "Unrug mint and spend must share the same script");
    const script = { code: applyCborEncoding(spendCode), version: LANGUAGE_VERSION };
    return {
      script,
      policyId: resolveScriptHash(script.code, script.version),
      address: this.builder.scriptAddress(script),
    };
  }

  /** Convert slots to the exact POSIX endpoints used in the validator. */
  validityTimes({ invalidBefore, invalidHereafter }: UnrugValidity) {
    requireUnrug(
      Number.isSafeInteger(invalidBefore) && Number.isSafeInteger(invalidHereafter) &&
        invalidBefore >= 0 && invalidBefore < invalidHereafter,
      "Expected finite, ordered validity slots",
    );
    const lower = BigInt(this.builder.timeAt(invalidBefore));
    const upper = BigInt(this.builder.timeAt(invalidHereafter));
    requireUnrug(lower >= 0n && lower < upper && upper - lower <= 120_000n, "Invalid Unrug validity interval");
    return { lower, upper };
  }

  /** Authenticate the shape of protocol state; the ledger checks that the UTxO is current. */
  readState(input: UnrugUtxo): { datum: UnrugDatum; lovelace: bigint } {
    const { address, policyId } = this.getScripts();
    const utxo = toUtxo(input);
    requireUnrug(utxo.address === address && utxo.datum?.type === "inline", "Expected Unrug script address and inline datum");
    const datum = decodeUnrugDatum(utxo.datum.data.content);
    requireUnrug(
      Object.keys(utxo.value).length === 2 && utxo.value[policyId + datum.id] === 1n,
      "Expected exactly one matching identity token and ADA",
    );
    const lovelace = utxo.value.lovelace;
    requireUnrug(lovelace !== undefined && lovelace > 0n, "Expected positive script lovelace");
    if (datum.kind === "campaign") {
      validateCampaignTerms(datum.terms);
    } else {
      requireUnrug(
        datum.claimed >= 0n && datum.claimed < datum.principal && datum.reserve > 0n &&
          lovelace === datum.principal - datum.claimed + datum.reserve,
        "Position value does not match its datum",
      );
    }
    return { datum, lovelace };
  }

  /** Find the current unspent state by identity. Call again after a stale-input rejection. */
  async findState(id: string): Promise<UTxO | undefined> {
    const { address, policyId } = this.getScripts();
    requireUnrug(/^[0-9a-f]{64}$/i.test(id), "Expected a 32-byte Unrug identity");
    const unit = policyId + id.toLowerCase();
    const matches = await this.input.provider.fetchAddressUTxOs(address, unit);
    const states = matches.filter((utxo) => utxo.output.amount.some((asset) => asset.unit === unit));
    requireUnrug(states.length <= 1, "Indexer returned multiple outputs for the same Unrug identity");
    const state = states[0];
    if (state) this.readState(state);
    return state;
  }

  async createCampaign(input: CreateCampaignInput): Promise<BuiltTx> {
    const { upper } = this.validityTimes(input.validity);
    validateCampaignTerms(input.terms);
    requireUnrug(upper < input.terms.fundingClose, "Campaign validity must end before funding closes");
    const seed = this.keySeed(input.seed);
    const id = deriveUnrugIdentity(seed);
    const datum = { kind: "campaign", id, terms: input.terms, status: { kind: "original" } } as const;
    // Future config spends preserve the exact ADA, even as the status datum grows.
    const latestSnapshot = input.terms.vestingEnd - 1n;
    await this.exactOutput({
      ...datum,
      status: { kind: "pendingExit", snapshot: latestSnapshot, deadline: latestSnapshot + input.terms.exitDuration },
    }, input.lovelace);
    return this.build(input, [
      spend.pubKey({ utxo: seed }),
      this.mintIdentity(id, 1n, encodeUnrugMintAction({ kind: "createCampaign", seed })),
      guard.pubKey({ keyHash: input.terms.founder.toLowerCase() }),
      await this.exactOutput(datum, input.lovelace),
    ]);
  }

  async deposit(input: DepositInput): Promise<BuiltTx> {
    const { upper } = this.validityTimes(input.validity);
    const { datum: campaign } = this.campaign(input.campaign);
    requireUnrug(campaign.status.kind === "original" && upper < campaign.terms.fundingClose, "Campaign funding is closed");
    requireUnrug(input.principal > 0n && input.reserve > 0n, "Principal and reserve must be positive");
    const seed = this.keySeed(input.seed);
    const id = deriveUnrugIdentity(seed);
    const datum: PositionDatum = {
      kind: "position", campaignId: campaign.id, id, investor: input.investor.toLowerCase(),
      principal: input.principal, claimed: 0n, reserve: input.reserve,
    };
    // Cover the largest possible claimed field even with just one lovelace of principal left.
    await this.exactOutput({ ...datum, claimed: input.principal - 1n }, input.reserve + 1n);
    return this.build(input, [
      spend.pubKey({ utxo: seed }),
      referenceInput({ utxo: input.campaign }),
      this.mintIdentity(id, 1n, encodeUnrugMintAction({ kind: "deposit", seed })),
      guard.pubKey({ keyHash: datum.investor }),
      await this.exactOutput(datum, input.principal + input.reserve),
    ]);
  }

  async approveAcceleration(input: ApproveAccelerationInput): Promise<BuiltTx> {
    const { lower, upper } = this.validityTimes(input.validity);
    const { datum, lovelace } = this.campaign(input.campaign);
    requireUnrug(
      datum.status.kind === "original" && lower >= datum.terms.fundingClose && upper < datum.terms.vestingEnd,
      "Approval must be after funding closes and strictly before vesting ends",
    );
    const voters = [...new Set(input.voters.map((key) => key.toLowerCase()))];
    requireUnrug(
      voters.length === input.voters.length && BigInt(voters.length) >= datum.terms.quorum &&
        voters.every((key) => datum.terms.voters.includes(key)),
      "Supply distinct eligible voters meeting the campaign quorum",
    );
    return this.build(input, [
      this.spendState(input.campaign, { kind: "approve" }),
      ...voters.map((keyHash) => guard.pubKey({ keyHash })),
      await this.exactOutput({
        ...datum,
        status: { kind: "pendingExit", snapshot: upper, deadline: upper + datum.terms.exitDuration },
      }, lovelace),
    ]);
  }

  async activateAcceleration(input: ActivateAccelerationInput): Promise<BuiltTx> {
    const { lower } = this.validityTimes(input.validity);
    const { datum, lovelace } = this.campaign(input.campaign);
    requireUnrug(datum.status.kind === "pendingExit" && lower >= datum.status.deadline, "Activation requires an expired exit window");
    return this.build(input, [
      this.spendState(input.campaign, { kind: "activate" }),
      await this.exactOutput({ ...datum, status: { ...datum.status, kind: "accelerated" } }, lovelace),
    ]);
  }

  async claimVested(input: ClaimVestedInput): Promise<BuiltTx> {
    const { lower } = this.validityTimes(input.validity);
    const { campaign, position } = this.position(input);
    const { status, terms } = campaign;
    requireUnrug(
      status.kind === "original" || (status.kind === "pendingExit" && lower >= status.snapshot),
      "Claims require original vesting or the frozen pending entitlement",
    );
    const time = status.kind === "original" ? lower : status.snapshot;
    const claimed = position.claimed + input.amount;
    requireUnrug(
      input.amount > 0n && claimed < position.principal &&
        claimed <= vestedPrincipal(position.principal, terms, time),
      "Claim must be positive, within unpaid vested principal, and leave principal locked",
    );
    return this.build(input, [
      this.spendState(input.position, { kind: "claim", amount: input.amount }),
      referenceInput({ utxo: input.campaign }),
      guard.pubKey({ keyHash: terms.founder }),
      await this.payout(input.founderAddress, terms.founder, input.amount),
      await this.exactOutput({ ...position, claimed }, position.principal - claimed + position.reserve),
    ]);
  }

  async exitPosition(input: ExitPositionInput): Promise<BuiltTx> {
    const { lower, upper } = this.validityTimes(input.validity);
    const { campaign, position } = this.position(input);
    const { status, terms } = campaign;
    requireUnrug(
      status.kind === "pendingExit" && lower >= status.snapshot && upper < status.deadline,
      "Exit validity must start at or after the snapshot and end strictly before the deadline",
    );
    const frozen = vestedPrincipal(position.principal, terms, status.snapshot);
    return this.closePosition(input, campaign.terms, position, "exit", frozen - position.claimed,
      position.principal - frozen + position.reserve);
  }

  async settlePosition(input: SettlePositionInput): Promise<BuiltTx> {
    const { lower } = this.validityTimes(input.validity);
    const { campaign, position } = this.position(input);
    const { status, terms } = campaign;
    requireUnrug(
      (status.kind === "original" && lower >= terms.vestingEnd) ||
        (status.kind === "accelerated" && lower >= status.deadline),
      "Settlement requires original maturity or activated acceleration",
    );
    return this.closePosition(input, terms, position, "settle", position.principal - position.claimed, position.reserve);
  }

  private build(input: TimedAction, parts: Parameters<TxBuilder["build"]>[0]) {
    return this.builder.build([validity(input.validity), parts], {
      payer: this.input.wallet,
      canSelect: (utxo) => Boolean(deserializeAddress(utxo.address).pubKeyHash),
    });
  }

  private campaign(utxo: UnrugUtxo) {
    const { datum, lovelace } = this.readState(utxo);
    requireUnrug(datum.kind === "campaign", "Expected a campaign UTxO");
    return { datum, lovelace };
  }

  private position(input: PositionAction) {
    const { datum: campaign } = this.campaign(input.campaign);
    const { datum: position } = this.readState(input.position);
    requireUnrug(position.kind === "position" && position.campaignId === campaign.id, "Position belongs to a different campaign");
    return { campaign, position };
  }

  private keySeed(input: UnrugUtxo): Utxo {
    const seed = toUtxo(input);
    requireUnrug(deserializeAddress(seed.address).pubKeyHash, "The seed must be key-controlled");
    return seed;
  }

  private mintIdentity(id: string, quantity: bigint, data: ReturnType<typeof encodeUnrugMintAction>) {
    return mint.plutus({ script: this.getScripts().script, redeemer: { data }, assets: { [id]: quantity } });
  }

  private spendState(utxo: UnrugUtxo, action: UnrugSpendAction) {
    return spend.plutus({ utxo, script: this.getScripts().script, redeemer: { data: encodeUnrugSpendAction(action) } });
  }

  private async exactOutput(datum: UnrugDatum, lovelace: bigint) {
    const { address, policyId } = this.getScripts();
    requireUnrug(lovelace > 0n, "Unrug output requires positive lovelace");
    const part = output({
      address,
      value: { lovelace, [policyId + datum.id]: 1n },
      datum: { type: "inline", data: encodeUnrugDatum(datum) },
      label: datum.kind,
    });
    const { params } = await this.builder.chain();
    const minimum = minCoin(part, params);
    requireUnrug(lovelace >= minimum, `Unrug ${datum.kind} output needs at least ${minimum} lovelace for min-ADA`);
    return part;
  }

  private async payout(address: string, recipient: string, lovelace: bigint) {
    requireUnrug(deserializeAddress(address).pubKeyHash === recipient, "Payout address does not match the required payment key");
    const { params } = await this.builder.chain();
    const minimum = minCoin(output({ address, value: { lovelace } }), params);
    return output({ address, value: { lovelace: lovelace < minimum ? minimum : lovelace } });
  }

  private async closePosition(
    input: ExitPositionInput,
    terms: CampaignTerms,
    position: PositionDatum,
    action: "exit" | "settle",
    founderDue: bigint,
    investorDue: bigint,
  ) {
    requireUnrug(founderDue >= 0n && investorDue > 0n, "Invalid position payout amounts");
    const parts = [
      this.spendState(input.position, { kind: action }),
      referenceInput({ utxo: input.campaign }),
      this.mintIdentity(position.id, -1n, encodeUnrugMintAction({ kind: "burnPosition" })),
    ];
    const payouts = terms.founder === position.investor
      ? [await this.payout(input.investorAddress, position.investor, investorDue + founderDue)]
      : [
          await this.payout(input.investorAddress, position.investor, investorDue),
          ...(founderDue > 0n ? [await this.payout(input.founderAddress, terms.founder, founderDue)] : []),
        ];
    const signers = action === "exit" ? [guard.pubKey({ keyHash: position.investor })] : [];
    return this.build(input, [...parts, ...payouts, ...signers]);
  }
}
