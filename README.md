# Unrug

**Fund ideas, not blind promises.**

Unrug is a Cardano fundraising prototype. Backers deposit test ADA into independent positions, and founders can claim only what has vested. If a campaign’s designated approvers authorize an early release, the original schedule freezes and a withdrawal window opens. During that window, each backer can reclaim their unvested principal without the founder’s signature. After the window closes, anyone can activate the early release for positions that remain.

Built by [Harish Kotra](https://harishkotra.me) · [Check out my other builds](https://dailybuild.xyz)

## Try it on Preprod

Install Git, Node.js 22+, npm, [Aiken 1.1.24](https://aiken-lang.org/installation-instructions), and [Just](https://just.systems/). A CIP-30 browser wallet and test ADA are needed for transactions; browsing only needs a provider.

```sh
git clone https://github.com/harishkotra/unrug.git
cd unrug
cp frontend/.env.example frontend/.env.local
```

Choose one provider in `frontend/.env.local`:

```dotenv
# Demeter: paste the authenticated URL for a Preprod Blockfrost port.
DEMETER_BLOCKFROST_URL=

# Direct Blockfrost: leave the Demeter field blank and set a Preprod project ID.
BLOCKFROST_PROJECT_ID=
```

```sh
just frontend
```

Open the printed URL in the browser profile with your wallet extension. The local Vite server proxies provider calls; the credential stays in the local server configuration. Do not add a `VITE_` prefix or put secrets in the tracked root `.env`, which the scaffold uses for shared devnet endpoints.

1. **Founder:** Connect a Preprod wallet, create a campaign, and review the funding deadline, release schedule, eligible approvers, and minimum exit window. For a multi-wallet demo, choose two or more distinct approvers and require at least two signatures.
2. **Backer:** Connect a different wallet, open the campaign, and fund a position before funding closes. The deposit review separates principal, the refundable reserve, and network fees.
3. **Approvers:** After funding closes and before original maturity, prepare the early-release approval. If multiple wallets are required, share the same unsigned draft, collect each verified signature, then submit before the draft expires.
4. **Backer:** Once the exit window opens, review your refund and authorize the exit before the deadline. Leave a second position open if you want to demonstrate settlement after activation.
5. **Anyone:** Once the window expires, activate early release. Settle a remaining position to pay unpaid principal to the founder and return its reserve to the backer.

Keep separate test ADA available for fees and ADA-only collateral. Wait for on-chain confirmation before proceeding to a step that depends on the previous transaction.

## Architecture

```mermaid
flowchart LR
    A["Aiken · Plutus V3"] --> B["CIP-57 blueprint"]
    B --> M["MeshJS transaction client"]
    C["Contracts Library linear vesting"] --> A
    M --> UI["React / Vite app"]
    UI --> P["Preprod provider via local proxy"]
    UI --> W["CIP-30 wallet · review, sign, submit"]
    W --> L["Cardano Preprod ledger"]
    L --> P
    M --> Y["Local Yaci integration tests"]
```

| Directory | Responsibility |
| --- | --- |
| `on-chain/` | Aiken validators, identity minting, vesting, approval and settlement checks |
| `blueprint/` | Generated CIP-57 interface shared across components |
| `off-chain/` | MeshJS 2.0.1 transaction builders, datum codecs, and tests |
| `frontend/` | React 19, TypeScript, Vite, CIP-30 wallet flow and Preprod reads |
| `devnet/` | Yaci DevKit smoke and integration orchestration |

The same Plutus V3 script acts as the minting policy and spending validator. Each campaign and position is authenticated by a token named from a consumed seed UTxO. Deposits and position actions reference the current campaign output. Each settlement spends one position and burns its identity; investor and founder payouts are checked on-chain.

```mermaid
stateDiagram-v2
    [*] --> Original: Create campaign
    Original --> PendingExit: Approvers sign early release
    PendingExit --> Accelerated: Deadline passes and anyone activates
    note right of PendingExit
      Vesting is frozen at the approval snapshot.
      Backers can exit inside the protected interval.
    end note
```

### Vesting and payout accounting

The financial validation path calls the Apache-2.0 [Contracts Library Aiken release `v0.2.0`](https://github.com/input-output-hk/contracts-library-aiken/tree/14845802e638f57c1a241a667fcc3fda1ba042fe). Unrug wraps the linear calculation without modifying the upstream implementation:

```aiken
use contracts_library/vesting/linear

pub fn vested_principal(principal: Int, start: Int, end: Int, timestamp: Int) -> Int {
  expect principal > 0 && start < end
  linear.vested_quantity(principal, start, end, timestamp)
}
```

Amounts are integer lovelace. If `D` is the deposit, `W` is the founder’s previous claims, and `S` is vested principal at approval, an exit pays the investor `D − S` plus their reserve and the founder `S − W`. This accounts for every lovelace of principal; fees and any minimum-output top-ups come from separate funding. Approvers sign one transaction under a fixed quorum of payment keys, with one vote per eligible key.

The TypeScript client exposes `createCampaign`, `deposit`, `claimVested`, `approveAcceleration`, `exitPosition`, `activateAcceleration`, and `settlePosition` through `UnrugContract`. See [`frontend/src/actions.ts`](frontend/src/actions.ts) for working request examples and [`off-chain/src/unrug.integration.test.ts`](off-chain/src/unrug.integration.test.ts) for an end-to-end example.

## Verify the build

```sh
just build
just test-on-chain
just test-off-chain

# Require live Yaci integration; missing or unavailable devnet fails the command.
CARDANO_INIT_REQUIRE_DEVNET=1 just test

# Use an already-running local Yaci with indexer :8080 and admin API :10000.
CARDANO_INIT_REQUIRE_DEVNET=1 YACI_USE_RUNNING_DEVNET=1 just test
```

The scaffold can start Yaci DevKit 0.12.0 itself. The strict suite requires confirmed Unrug settlement. The Unrug lifecycle, original gift-card round-trip, and Contracts Library split have passed individually on live Yaci. On December 13, a strict aggregate rerun passed 61 Aiken and two MeshJS checks, then failed waiting for the local Yaci node/indexer. Earlier aggregate attempts encountered faucet HTTP 500 responses. An offline green run does not establish devnet success.

## Verified Preprod evidence

| Item | Value |
| --- | --- |
| Unrug script address | `addr_test1wzueurtahsc2935zhr9xnely7p5qa9pz3fgkkn0wpgluhmclqx9fk` |
| Campaign and position identity policy | `b99e0d7dbc30a2c682b8ca69e7e4f0680e94228a516b4dee0a3fcbef` |
| Campaign creation | [`0fcb2248…e1d94`](https://preprod.cardanoscan.io/transaction/0fcb2248377233c7040b1556e3e9308d8c1281b21b020fcff54e4106ee4e1d94) |
| Backer deposit | [`b1565a59…934e5`](https://preprod.cardanoscan.io/transaction/b1565a59e88efed387086c988b03077e480da4e3fdd2ec2e860722baf9d934e5) |
| Early-release approval | [`e8441bf2…dbdef`](https://preprod.cardanoscan.io/transaction/e8441bf2869779c09b2f9763083fcbfc629f0aa0f6e19e7e776c007bfd1dbdef) |

The Preprod example used one approver and one confirmed backer position. Protected exit, multi-wallet approval, activation, and final settlement are covered by local tests; the full lifecycle has not been independently verified on Preprod. Create a new campaign to try the flow with fresh deadlines.

## Fork and contribute

Fork the repository on GitHub, clone your fork, and create a focused branch (`git switch -c improve/your-change`). Run the build and relevant tests. In your pull request, describe the behavior, network and test results. For a validator change, include the matching builder update, regenerated blueprint verification, and tests for rejected as well as accepted transitions. Keep generated artifacts, credentials, and wallet keys out of Git.

Ideas worth trying:

- **Campaign descriptions:** add discoverable titles and links without treating untrusted metadata as authoritative terms.
- **Better quorum coordination:** build an approval handoff that explains who still needs to sign and when a draft expires.
- **Read-only history:** index campaign events so closed positions and historical payouts stay visible beyond the current recent-history window.
- **Provider fallback:** add Koios with integration tests for both providers.
- **Notifications:** let backers opt in to an exit-window reminder. Wallet authorization stays with the user.

## Credit and limitations

The first commit was generated with [cardano-init 0.6.1](https://github.com/input-output-hk/cardano-init) and retains the original gift-card scaffold and checks. Unrug’s campaign state machine, position accounting, transaction builders, integration harness and frontend are project additions. Inspiration includes [MolochDAO Ragequit](https://molochdao.com/), timelocks, and linear vesting. Additional tooling includes the [Cardano Developer Portal](https://developers.cardano.org/), [MeshJS](https://meshjs.dev/) and [Yaci DevKit](https://devkit.yaci.xyz/).

This prototype is for Cardano Preprod and test ADA. The exit right applies only during the approved window and only to unvested principal. Unrug does not guarantee founder delivery, investment returns or recovery of vested funds. It is not independently audited.

## License

MITNC-1.1: MIT-style terms plus a No Capture clause.

Use, copy, modify, merge, publish, distribute and sell this freely, commercial use included.

It is not OSI open source. A lab that trains on public knowledge and then restricts public
research, or VIP-gates frontier models to a hand-picked few, is excluded from the license
until that conduct has been cured publicly for 30 consecutive days.

See [LICENSE](LICENSE) for the full text.
