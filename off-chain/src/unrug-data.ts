import { deserializeDatum, mConStr, resolveDataHash, type Data } from "@meshsdk/core";
import type { SeedUtxo } from "./contract.js";

export type CampaignTerms = {
  founder: string;
  fundingClose: bigint;
  vestingStart: bigint;
  vestingEnd: bigint;
  voters: readonly string[];
  quorum: bigint;
  exitDuration: bigint;
};

export type CampaignStatus =
  | { kind: "original" }
  | { kind: "pendingExit" | "accelerated"; snapshot: bigint; deadline: bigint };

export type CampaignDatum = {
  kind: "campaign";
  id: string;
  terms: CampaignTerms;
  status: CampaignStatus;
};

export type PositionDatum = {
  kind: "position";
  campaignId: string;
  id: string;
  investor: string;
  principal: bigint;
  claimed: bigint;
  reserve: bigint;
};

export type UnrugDatum = CampaignDatum | PositionDatum;

export type UnrugMintAction =
  | { kind: "createCampaign" | "deposit"; seed: SeedUtxo }
  | { kind: "burnPosition" };

export type UnrugSpendAction =
  | { kind: "approve" | "activate" | "exit" | "settle" }
  | { kind: "claim"; amount: bigint };

export function requireUnrug(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function hex(value: unknown, bytes: number): string {
  requireUnrug(
    typeof value === "string" && value.length === bytes * 2 && /^[0-9a-f]+$/i.test(value),
    `Expected ${bytes} bytes in hexadecimal`,
  );
  return value.toLowerCase();
}

export function validateCampaignTerms(terms: CampaignTerms): void {
  hex(terms.founder, 28);
  requireUnrug(
    terms.fundingClose > 0n && terms.fundingClose <= terms.vestingStart &&
      terms.vestingStart < terms.vestingEnd && terms.exitDuration >= 10_000n,
    "Invalid funding, vesting or exit schedule",
  );
  const voters = terms.voters.map((key) => hex(key, 28));
  requireUnrug(
    voters.length <= 16 && new Set(voters).size === voters.length &&
      terms.quorum > 0n && terms.quorum <= BigInt(voters.length),
    "Expected at most 16 distinct voters and a quorum within that voter count",
  );
}

function seedData(seed: SeedUtxo): Data {
  requireUnrug(Number.isSafeInteger(seed.outputIndex) && seed.outputIndex >= 0, "Invalid seed output index");
  return mConStr(0, [hex(seed.txHash, 32), seed.outputIndex]);
}

/** Hash the canonical Plutus serialization of the seed's OutputReference. */
export function deriveUnrugIdentity(seed: SeedUtxo): string {
  return resolveDataHash(seedData(seed));
}

export function encodeUnrugDatum(datum: UnrugDatum): Data {
  const id = hex(datum.id, 32);
  if (datum.kind === "position") {
    return mConStr(1, [
      hex(datum.campaignId, 32), id, hex(datum.investor, 28),
      datum.principal, datum.claimed, datum.reserve,
    ]);
  }
  const { terms, status } = datum;
  return mConStr(0, [
    id,
    mConStr(0, [
      hex(terms.founder, 28), terms.fundingClose, terms.vestingStart, terms.vestingEnd,
      terms.voters.map((voter) => hex(voter, 28)), terms.quorum, terms.exitDuration,
    ]),
    status.kind === "original"
      ? mConStr(0, [])
      : mConStr(status.kind === "pendingExit" ? 1 : 2, [status.snapshot, status.deadline]),
  ]);
}

function constructorFields(data: unknown, index: bigint, count: number): unknown[] {
  requireUnrug(
    typeof data === "object" && data !== null && "constructor" in data &&
      (data as { constructor: unknown }).constructor === index &&
      "fields" in data && Array.isArray(data.fields) &&
      data.fields.length === count,
    `Expected Plutus constructor ${index} with ${count} fields`,
  );
  return data.fields;
}

function bytes(data: unknown, count: number): string {
  requireUnrug(typeof data === "object" && data !== null && "bytes" in data, "Expected Plutus bytes");
  return hex(data.bytes, count);
}

function integer(data: unknown): bigint {
  requireUnrug(
    typeof data === "object" && data !== null && "int" in data && typeof data.int === "bigint",
    "Expected Plutus integer",
  );
  return data.int;
}

function decodeStatus(data: unknown): CampaignStatus {
  if ((data as { constructor?: unknown } | null)?.constructor === 0n) {
    constructorFields(data, 0n, 0);
    return { kind: "original" };
  }
  const pending = (data as { constructor?: unknown } | null)?.constructor === 1n;
  const [snapshot, deadline] = constructorFields(data, pending ? 1n : 2n, 2);
  return { kind: pending ? "pendingExit" : "accelerated", snapshot: integer(snapshot), deadline: integer(deadline) };
}

export function decodeUnrugDatum(cbor: string): UnrugDatum {
  const data = deserializeDatum<{ constructor: bigint }>(cbor);
  if (data.constructor === 1n) {
    const [campaignId, id, investor, principal, claimed, reserve] = constructorFields(data, 1n, 6);
    return {
      kind: "position", campaignId: bytes(campaignId, 32), id: bytes(id, 32), investor: bytes(investor, 28),
      principal: integer(principal), claimed: integer(claimed), reserve: integer(reserve),
    };
  }
  const [id, terms, status] = constructorFields(data, 0n, 3);
  const [founder, fundingClose, vestingStart, vestingEnd, voters, quorum, exitDuration] =
    constructorFields(terms, 0n, 7);
  requireUnrug(
    typeof voters === "object" && voters !== null && "list" in voters && Array.isArray(voters.list),
    "Expected Plutus voter list",
  );
  return {
    kind: "campaign",
    id: bytes(id, 32),
    status: decodeStatus(status),
    terms: {
      founder: bytes(founder, 28),
      fundingClose: integer(fundingClose),
      vestingStart: integer(vestingStart),
      vestingEnd: integer(vestingEnd),
      voters: voters.list.map((voter: unknown) => bytes(voter, 28)),
      quorum: integer(quorum),
      exitDuration: integer(exitDuration),
    },
  };
}

export function encodeUnrugMintAction(action: UnrugMintAction): Data {
  switch (action.kind) {
    case "createCampaign": return mConStr(0, [seedData(action.seed)]);
    case "deposit": return mConStr(1, [seedData(action.seed)]);
    case "burnPosition": return mConStr(2, []);
  }
}

export function encodeUnrugSpendAction(action: UnrugSpendAction): Data {
  switch (action.kind) {
    case "approve": return mConStr(0, []);
    case "activate": return mConStr(1, []);
    case "claim": return mConStr(2, [action.amount]);
    case "exit": return mConStr(3, []);
    case "settle": return mConStr(4, []);
  }
}

/** The original vesting schedule, rounded down to whole lovelace. */
export function vestedPrincipal(principal: bigint, terms: CampaignTerms, time: bigint): bigint {
  if (time <= terms.vestingStart) return 0n;
  if (time >= terms.vestingEnd) return principal;
  return principal * (time - terms.vestingStart) / (terms.vestingEnd - terms.vestingStart);
}
