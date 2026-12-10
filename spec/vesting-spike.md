# Phase 0: local vesting payment proof

This experimental terminal split exercises the existing v0.2.0 linear vesting
library through `vesting.vested_principal` in an Aiken spending validator. It
is independent of Unrug's campaign, approval, and position state machines.

One ADA-only input supplies principal. Its datum fixes the operator, two
distinct recipient payment keys, and the start and end times in POSIX
milliseconds. An operator-signed spend takes the timestamp from the finite
ledger lower bound. The validator requires exactly the vested lovelace paid
to the beneficiary key and exactly the balance paid to the refund key. The
MeshJS harness funds fees and collateral from a separate wallet balance.

The fixture locks 20,000,001 lovelace and uses a lower bound at the schedule's
midpoint. The confirmed settlement must pay 10,000,000 lovelace to the
beneficiary and 10,000,001 to the refund address, with no continuation.

From the repository root, with a ready Yaci devnet already running:

```sh
just -f on-chain/Justfile build
cd off-chain
UNRUG_VESTING_SPIKE=1 npx vitest run src/vesting-spike.integration.test.ts
```

Start a devnet with `just -f devnet/Justfile dev` only if one isn't already
in use. The harness consumes the scaffold's `.env` endpoints and reads
`blueprint/plutus.json` directly. It is opt-in so the existing integration
suite can run independently.
