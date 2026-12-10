# Unrug protocol decisions

**Status:** Phase 1 Aiken implementation. Blueprint encodings and ledger timing still require verification by devnet transactions.

## Authentication and state

The unparameterized `unrug.unrug` script serves as both the global minting policy and spending validator. Protocol outputs use its enterprise script address (no stake credential), hold one identity token and ADA only, and carry an inline datum. An identity's 32-byte asset name is `blake2b_256(serialise_data(seed))`, with the seed encoded as the Aiken `OutputReference` constructor containing the transaction ID bytes and output index. Each creation consumes that seed; the ledger prevents reusing it for either identity type. Minting or burning permits exactly one asset entry under this policy.

Seed hash test vector: transaction ID `ab` repeated 32 times, output index `0`, yields `25d43aad349bd095ecfccad664d3796580d0a4d7368a16755942107b739dac9c`. Hash Plutus's canonical serialization of the reference, irrespective of how the transaction's redeemer was originally serialized.

The campaign NFT is never burned. A config spend retains it and the exact config ADA in one canonical continuation, preserving the original terms. Deposit and position spends reference the current unspent config by script address, campaign NFT and inline campaign datum. Every spend allows exactly one input with the protocol script payment hash, regardless of stake credential. Creation permits zero such inputs. Position spends also require any other spent inputs to be key-controlled so that other spending validators cannot count the same payout outputs. Reference inputs are unaffected.

## Blueprint ABI

Use `blueprint/plutus.json` as the machine-readable interface. Constructors are indexed in the order below; fields are listed in serialization order.

| Type | Constructors and field order |
|---|---|
| Datum | `0 Campaign(id, terms, status)`; `1 Position(campaign_id, id, investor, principal, claimed, reserve)` |
| Terms | `0 Terms(founder, funding_close, vesting_start, vesting_end, voters, quorum, exit_duration)` |
| Status | `0 Original`; `1 PendingExit(snapshot, deadline)`; `2 Accelerated(snapshot, deadline)` |
| Mint redeemer | `0 CreateCampaign(seed)`; `1 Deposit(seed)`; `2 BurnPosition` |
| Spend redeemer | `0 Approve`; `1 Activate`; `2 Claim(amount)`; `3 Exit`; `4 Settle` |

IDs are byte strings. Founder, investor and voters are 28-byte verification-key hashes. All amounts are lovelace; all times and durations are integer POSIX milliseconds. ADA and the sole proposal (release all remaining principal after the exit window, upon activation) are implicit and cannot be changed. The campaign creation transaction requires the founder signature; a deposit requires the investor signature. Both require a consumed seed, an upper validity bound strictly before funding close, and a single newly minted identity. Deposit also requires the original config reference, positive principal/reserve, zero claimed, and exactly `principal + reserve` at the position.

## Approval and timing

Creation requires `0 < funding_close <= vesting_start < vesting_end`, an exit duration of at least `10,000` ms, and a quorum of at least one and at most the number of distinct voters (maximum 16). Governance counts membership in the transaction's required signers once per eligible voter.

Both validity endpoints must be finite, `0 <= lower < upper`, and `upper − lower <= 120,000`. The validator uses raw endpoints conservatively, independent of endpoint inclusivity. Approval requires `lower >= funding_close` and `upper < vesting_end`; it consumes the original config and records `snapshot = upper` and `deadline = snapshot + exit_duration`. Earlier claims used a lower bound at or before their inclusion time, which is at or before approval's inclusion time and hence at or before the snapshot. This ordering also applies to claims included earlier in the same block. The slot-to-POSIX conversion must still be verified on-chain.

Exit requires `lower >= snapshot` and `upper < deadline` (so builders must leave a margin even when the ledger upper endpoint is exclusive). Permissionless activation requires `lower >= deadline` and preserves both timestamps. Pending founder claims require `lower >= snapshot` and use only the frozen entitlement, including after the deadline if activation has not yet occurred.

The 10-second floor leaves room for slot granularity on test networks with one-second slots. It is a technical minimum, not a practical investor response time; longer durations are set per campaign at creation.

## Settlement and reserves

Original vesting follows `floor(D × clamp(t − start, 0, end − start) / (end − start))`, using ContractsLibrary `vesting/linear.vested_quantity` through `on-chain/lib/vesting.ak`. A founder-signed `Claim(amount)` pays positive vested-but-unpaid principal, leaves positive principal locked, and continues the position with only `claimed` changed. Original claims use `lower`; pending claims use the snapshot. Activated positions close through `Settle`.

For principal `D` and prior claims `W`, the continuing output carries `D − W` plus the separately tracked, investor-funded reserve. An investor-signed `Exit` pays `D − S` plus the reserve to the investor and `S − W` to the founder, where `S` is original vesting at the snapshot. Permissionless `Settle` at original maturity or after activation pays the founder `D − W` and returns the reserve; pending positions must activate before settling. Both terminal paths require `BurnPosition`.

Payouts sum ADA by payment verification-key hash across outputs, irrespective of stake credential. If founder and investor use the same hash, one sum must cover both obligations. Fees are funded separately. If a nonzero payout needs more ADA to meet the ledger minimum, the initiator can add ADA from separate inputs. Choose a deposit reserve that also covers the minimum ADA for a continuation with little remaining principal; claims cannot top up or draw down the reserve.

## Threat model

Assume arbitrary transaction construction by founders, investors, quorum members, and outsiders. Reject fake reference state, unauthorized policy transitions, moved or duplicated identity assets, malformed continuing datums, duplicate signers, invalid time windows, grouped settlements, and attempts to satisfy separate payout obligations with the same ADA. Previously vested capital is outside exit protection; a lost investor key or lack of transaction fees can prevent redemption. Provider data can be stale; transaction validation is authoritative.

Prior art includes MolochDAO Ragequit, DAO timelocks, refundable fundraising, and vesting. Unrug combines individual position accounting, a frozen snapshot and a protected exit window on Cardano eUTxO.
