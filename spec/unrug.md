# Unrug protocol decisions

**Status:** Proposed. Blueprint encodings and ledger timing must be verified by devnet transactions.

## Authentication and state

Use a one-shot campaign NFT tied to a consumed seed. Its mint handler verifies the initial config output at the protocol script. A config spend must retain that NFT in one canonical continuation and preserve the original terms. Positions reference the current canonical config; spending a config and position together is forbidden. A separate position identity is derived from a consumed seed. Its mint path checks the investor signature, funding cutoff, initial datum, script address, and ADA locked. A terminal spend burns the position identity. The blueprint is the interface into MeshJS.

## Approval and timing

Use distinct, fixed signers with equal weight and an immutable quorum. The approval consumes the config and records the upper bound of a finite, short validity interval as the snapshot. The deadline is the snapshot plus the immutable exit duration. No earlier included claim can have a conservative lower bound above the snapshot, because its lower bound is at most its inclusion time, and approval cannot directly or indirectly give that claim a later timestamp. Verify ordering for transactions in the same block and the actual slot-to-POSIX conversion. Exit validity must fit within `[snapshot, deadline)`; activation validity must fit within `[deadline, ∞)`. Normalize or conservatively constrain endpoint inclusivity using the actual ledger representation. Pending founder claims use the frozen entitlement (and cannot claim ahead of the conservative time bound before the snapshot).

## Settlement and reserves

For principal `D` and prior claims `W`, the continuing output carries `D − W` plus a separately tracked, investor-funded reserve. A terminal exit pays `D − S` plus the reserve to the investor and `S − W` to the founder, where `S` is original vesting at the snapshot. Normal maturity or activated settlement pays the founder the remaining principal and returns the reserve. Transaction fees are funded separately. Require exactly one position input; aggregate payment obligations when credentials coincide, and validate output value against obligations. If a nonzero payout needs more ADA to meet the ledger minimum, the initiator may add the difference from separate inputs; it cannot come from protected principal or the reserve owed to the investor.

## Threat model

Assume arbitrary transaction construction by founders, investors, quorum members, and outsiders. Reject fake reference state, unauthorized policy transitions, moved or duplicated identity assets, malformed continuing datums, duplicate signers, invalid time windows, grouped settlements, and attempts to satisfy separate payout obligations with the same ADA. Previously vested capital is outside exit protection; a lost investor key or lack of transaction fees can prevent redemption. Provider data can be stale; transaction validation is authoritative.

Prior art includes MolochDAO Ragequit, DAO timelocks, refundable fundraising, and vesting. Unrug combines individual position accounting, a frozen snapshot and a protected exit window on Cardano eUTxO.
