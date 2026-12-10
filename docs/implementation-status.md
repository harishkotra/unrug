# Implementation status

## Phase 0 — Scaffold and toolchain

- GitHub repository: [harishkotra/unrug](https://github.com/harishkotra/unrug), created public at `2026-12-10T16:45:06Z` after kickoff. The untouched `cardano-init@0.6.1` Aiken/MeshJS/Yaci scaffold is the first commit (`df83395`) and was pushed to `master`.
- The scaffold's `.env` contained only a network name and blank endpoint fields at publication. Keep provider credentials and wallet secrets out of the shared connection file.
- Local tools: Aiken `1.1.24`, Node `22.22.3`, npm `12.2.3`, Just `1.59.0`, Docker client and engine `29.10.1`. Aiken stdlib is pinned to `v4.0.0`; MeshJS core is pinned to `2.0.1`.
- `just build` passed: Aiken reported zero errors and warnings and MeshJS bundled four scaffold validators. Dependency lockfiles record the resolved baseline.
- Baseline `just test` exited zero: 5 Aiken checks and 2 MeshJS checks passed. The off-chain integration test and devnet smoke test skipped because no Yaci CLI or local indexer was available at the time. A strict rerun is required.
- Selected Contracts Library Aiken `v0.2.0`: the manifest matches Aiken `1.1.24`, Plutus V3 and stdlib `v4.0.0`. `on-chain/lib/vesting.ak` wraps its `vested_quantity` predicate. The strict `just test` run compiled it and passed all 6 Aiken and 2 MeshJS unit checks. The run then exited 1 because the global Yaci package had not exposed its executable on `PATH`. Linked the installed package executable and started `CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration` to retry.
- A library-backed validator transaction is still pending. The stock vesting validator's cancellation and continuation rules are incompatible with Unrug's frozen refunds and cumulative claims. See [protocol decisions](../spec/unrug.md).
- Added an opt-in [vesting payment proof](../spec/vesting-spike.md). It compiled and passed local Plutus evaluation; Yaci confirmation of the lock, settlement, and outputs remains outstanding.
- Strict devnet smoke first timed out during the Cardano node download. A retry at 600 seconds exposed two blockers: Yaci's release-asset downloads timed out, and a separate Node process already uses port 3001. Direct release downloads also failed (transfer timeout and DNS resolution errors). The harness supports a separate port via `YACI_NODE_PORT`. Trying the official Yaci Docker image as an alternate way to get the same local ledger running.

## Phase 1 — Protocol core

- Implemented the unparameterized Unrug minting and spending validator in `on-chain/validators/unrug.ak`. Contracts Library determines founder vesting and frozen exit entitlements. See `spec/unrug.md` for the transaction ABI.
- `just -f on-chain/Justfile build` and `just -f on-chain/Justfile test` passed: 55 Unrug checks, five scaffold checks, and one library vesting check. Positive Aiken fixtures used up to 622,129 memory units and 228,929,907 CPU units; end-to-end ledger budgets are unmeasured.
- The Phase 0 devnet and library payment gates remain open. The Docker download failed with unexpected EOF; a retry after reopening Docker Desktop found its socket unavailable again.

## Phase 2 — Protocol client

- Started MeshJS builders against the Aiken ABI. Devnet lifecycle verification remains blocked.
- Upstream: [Contracts Library Aiken `v0.2.0`](https://github.com/input-output-hk/contracts-library-aiken/tree/14845802e638f57c1a241a667fcc3fda1ba042fe), Apache-2.0, imported without source changes; [umbrella catalog and specifications](https://github.com/input-output-hk/contracts-library/tree/34747a100eb1be1c0477eec2ff09c2e76b9c614e).
- Owner confirmed the kickoff form was submitted. Individual registration and eligibility are separate owner responsibilities. Final code submission closes December 13 at 18:00 UTC.
