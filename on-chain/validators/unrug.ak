use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash, blake2b_256}
use aiken/interval.{Finite}
use cardano/address.{Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use vesting.{vested_principal}

pub type Terms {
  founder: VerificationKeyHash,
  funding_close: Int,
  vesting_start: Int,
  vesting_end: Int,
  voters: List<VerificationKeyHash>,
  quorum: Int,
  exit_duration: Int,
}

pub type Status {
  Original
  PendingExit { snapshot: Int, deadline: Int }
  Accelerated { snapshot: Int, deadline: Int }
}

pub type Datum {
  Campaign { id: AssetName, terms: Terms, status: Status }
  Position {
    campaign_id: AssetName,
    id: AssetName,
    investor: VerificationKeyHash,
    principal: Int,
    claimed: Int,
    reserve: Int,
  }
}

pub type MintAction {
  CreateCampaign { seed: OutputReference }
  Deposit { seed: OutputReference }
  BurnPosition
}

pub type SpendAction {
  Approve
  Activate
  Claim { amount: Int }
  Exit
  Settle
}

const max_validity_width = 120_000

const min_exit_duration = 10_000

const max_voters = 16

pub fn identity(seed: OutputReference) -> AssetName {
  blake2b_256(builtin.serialise_data(seed))
}

fn validity(tx: Transaction) -> (Int, Int) {
  expect Finite(lower) = tx.validity_range.lower_bound.bound_type
  expect Finite(upper) = tx.validity_range.upper_bound.bound_type
  // Use raw bounds conservatively, regardless of endpoint inclusivity.
  expect lower >= 0 && lower < upper && upper - lower <= max_validity_width
  (lower, upper)
}

fn signed_by(tx: Transaction, key: VerificationKeyHash) -> Bool {
  list.has(tx.extra_signatories, key)
}

fn valid_terms(terms: Terms) -> Bool {
  let count = list.length(terms.voters)
  and {
    builtin.length_of_bytearray(terms.founder) == 28,
    terms.funding_close > 0,
    terms.funding_close <= terms.vesting_start,
    terms.vesting_start < terms.vesting_end,
    terms.exit_duration >= min_exit_duration,
    terms.quorum > 0,
    terms.quorum <= count,
    count <= max_voters,
    list.all(terms.voters, fn(key) { builtin.length_of_bytearray(key) == 28 }),
    list.length(list.unique(terms.voters)) == count,
  }
}

fn protocol_inputs(tx: Transaction, policy: PolicyId) -> List<Input> {
  list.filter(
    tx.inputs,
    fn(input) { input.output.address.payment_credential == Script(policy) },
  )
}

fn mint_pairs(tx: Transaction, policy: PolicyId) -> List<Pair<AssetName, Int>> {
  tx.mint |> assets.tokens(policy) |> dict.to_pairs()
}

fn inline_datum(output: Output) -> Datum {
  expect InlineDatum(raw) = output.datum
  expect datum: Datum = raw
  datum
}

fn identity_output(output: Output, policy: PolicyId, id: AssetName) -> Bool {
  and {
    output.address == address.from_script(policy),
    assets.without_lovelace(output.value) == assets.from_asset(policy, id, 1),
  }
}

fn continuation(
  outputs: List<Output>,
  policy: PolicyId,
  id: AssetName,
) -> Output {
  expect [output] = list.filter(
    outputs,
    fn(output) { identity_output(output, policy, id) },
  )
  output
}

fn campaign_reference(tx: Transaction, policy: PolicyId, id: AssetName) -> Datum {
  expect [input] = list.filter(
    tx.reference_inputs,
    fn(input) { identity_output(input.output, policy, id) },
  )
  let datum = inline_datum(input.output)
  expect Campaign { id: actual, .. } = datum
  expect actual == id
  datum
}

fn remains_locked(output: Output, expected: Datum, lovelace: Int) -> Bool {
  and {
    output.datum == InlineDatum(expected),
    assets.lovelace_of(output.value) == lovelace,
  }
}

fn mint_output(
  tx: Transaction,
  policy: PolicyId,
  seed: OutputReference,
) -> (AssetName, Output) {
  expect [] = protocol_inputs(tx, policy)
  expect list.any(tx.inputs, fn(input) { input.output_reference == seed })
  let id = identity(seed)
  expect mint_pairs(tx, policy) == [Pair(id, 1)]
  (id, continuation(tx.outputs, policy, id))
}

fn create_campaign(
  tx: Transaction,
  policy: PolicyId,
  seed: OutputReference,
) -> Bool {
  let (id, output) = mint_output(tx, policy, seed)
  expect Campaign { id: actual, terms, status: Original } = inline_datum(output)
  let (_, upper) = validity(tx)
  and {
    actual == id,
    valid_terms(terms),
    signed_by(tx, terms.founder),
    upper < terms.funding_close,
  }
}

fn deposit(tx: Transaction, policy: PolicyId, seed: OutputReference) -> Bool {
  let (id, output) = mint_output(tx, policy, seed)
  expect
      Position {
        campaign_id,
        id: actual,
        investor,
        principal,
        claimed,
        reserve,
      }
    = inline_datum(output)
  expect Campaign { terms, status: Original, .. } = campaign_reference(
    tx,
    policy,
    campaign_id,
  )
  let (_, upper) = validity(tx)
  and {
    actual == id,
    builtin.length_of_bytearray(investor) == 28,
    signed_by(tx, investor),
    upper < terms.funding_close,
    principal > 0,
    claimed == 0,
    reserve > 0,
    assets.lovelace_of(output.value) == principal + reserve,
  }
}

fn transition_campaign(
  datum: Datum,
  action: SpendAction,
  input: Output,
  policy: PolicyId,
  tx: Transaction,
  lower: Int,
  upper: Int,
) -> Bool {
  expect Campaign { id, terms, status } = datum
  expect mint_pairs(tx, policy) == []
  let next = when (status, action) is {
    (Original, Approve) -> {
      expect lower >= terms.funding_close && upper < terms.vesting_end
      expect
        list.count(terms.voters, fn(key) { signed_by(tx, key) }) >= terms.quorum
      PendingExit { snapshot: upper, deadline: upper + terms.exit_duration }
    }
    (PendingExit { snapshot, deadline }, Activate) -> {
      expect lower >= deadline
      Accelerated { snapshot, deadline }
    }
    _ -> fail
  }
  remains_locked(
    continuation(tx.outputs, policy, id),
    Campaign { id, terms, status: next },
    assets.lovelace_of(input.value),
  )
}

fn paid_to(outputs: List<Output>, recipient: VerificationKeyHash) -> Int {
  list.foldl(
    outputs,
    0,
    fn(output, total) {
      if output.address.payment_credential == VerificationKey(recipient) {
        total + assets.lovelace_of(output.value)
      } else {
        total
      }
    },
  )
}

fn close_position(
  tx: Transaction,
  policy: PolicyId,
  id: AssetName,
  founder: VerificationKeyHash,
  founder_due: Int,
  investor: VerificationKeyHash,
  investor_due: Int,
) -> Bool {
  expect mint_pairs(tx, policy) == [Pair(id, -1)]
  expect founder_due >= 0 && investor_due > 0
  if founder == investor {
    paid_to(tx.outputs, founder) >= founder_due + investor_due
  } else {
    paid_to(tx.outputs, founder) >= founder_due && paid_to(tx.outputs, investor) >= investor_due
  }
}

fn transition_position(
  datum: Datum,
  action: SpendAction,
  input: Output,
  policy: PolicyId,
  tx: Transaction,
  lower: Int,
  upper: Int,
) -> Bool {
  expect Position { campaign_id, id, investor, principal, claimed, reserve } = datum
  expect Campaign { terms, status, .. } = campaign_reference(
    tx,
    policy,
    campaign_id,
  )
  expect assets.lovelace_of(input.value) == principal - claimed + reserve
  let founder = terms.founder
  when action is {
    Claim { amount } -> {
      let vested = when status is {
        Original ->
          vested_principal(
            principal,
            terms.vesting_start,
            terms.vesting_end,
            lower,
          )
        PendingExit { snapshot, .. } -> {
          expect lower >= snapshot
          vested_principal(
            principal,
            terms.vesting_start,
            terms.vesting_end,
            snapshot,
          )
        }
        Accelerated { .. } -> fail
      }
      and {
        signed_by(tx, founder),
        amount > 0,
        claimed + amount <= vested,
        // A claim always leaves principal; use Settle or Exit to close.
        claimed + amount < principal,
        mint_pairs(tx, policy) == [],
        paid_to(tx.outputs, founder) >= amount,
        remains_locked(
          continuation(tx.outputs, policy, id),
          Position {
            campaign_id,
            id,
            investor,
            principal,
            claimed: claimed + amount,
            reserve,
          },
          principal - claimed - amount + reserve,
        ),
      }
    }
    Exit -> {
      expect PendingExit { snapshot, deadline } = status
      expect signed_by(tx, investor) && lower >= snapshot && upper < deadline
      let frozen = vested_principal(
        principal,
        terms.vesting_start,
        terms.vesting_end,
        snapshot,
      )
      close_position(
        tx,
        policy,
        id,
        founder,
        frozen - claimed,
        investor,
        principal - frozen + reserve,
      )
    }
    Settle -> {
      expect
        when status is {
          Original -> lower >= terms.vesting_end
          Accelerated { deadline, .. } -> lower >= deadline
          PendingExit { .. } -> False
        }
      close_position(
        tx,
        policy,
        id,
        founder,
        principal - claimed,
        investor,
        reserve,
      )
    }
    _ -> fail
  }
}

validator unrug {
  mint(action: MintAction, policy: PolicyId, tx: Transaction) {
    when action is {
      CreateCampaign { seed } -> create_campaign(tx, policy, seed)
      Deposit { seed } -> deposit(tx, policy, seed)
      BurnPosition -> {
        expect [input] = protocol_inputs(tx, policy)
        expect Position { id, .. } = inline_datum(input.output)
        identity_output(input.output, policy, id) && mint_pairs(tx, policy) == [
          Pair(id, -1),
        ]
      }
    }
  }

  spend(
    datum: Option<Datum>,
    action: SpendAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(own) = list.find(
      tx.inputs,
      fn(input) { input.output_reference == own_ref },
    )
    expect Script(policy) = own.output.address.payment_credential
    expect Some(current) = datum
    expect own.output.datum == InlineDatum(current)
    let (lower, upper) = validity(tx)
    when current is {
      Campaign { id, .. } -> {
        expect [_] = protocol_inputs(tx, policy)
        identity_output(own.output, policy, id) && transition_campaign(
          current,
          action,
          own.output,
          policy,
          tx,
          lower,
          upper,
        )
      }
      Position { id, .. } -> {
        // Payouts use ordinary key outputs. Keep other spending validators
        // from independently counting those same outputs.
        expect
          list.all(
            tx.inputs,
            fn(input) {
              input.output_reference == own_ref || when
                input.output.address.payment_credential
              is {
                VerificationKey(_) -> True
                Script(_) -> False
              }
            },
          )
        identity_output(own.output, policy, id) && transition_position(
          current,
          action,
          own.output,
          policy,
          tx,
          lower,
          upper,
        )
      }
    }
  }

  else(_) {
    fail
  }
}

const test_policy = #"abababababababababababababababababababababababababababab"

const founder_key = #"11111111111111111111111111111111111111111111111111111111"

const investor_key = #"22222222222222222222222222222222222222222222222222222222"

const voter_key = #"33333333333333333333333333333333333333333333333333333333"

const test_terms =
  Terms {
    founder: founder_key,
    funding_close: 10_000,
    vesting_start: 20_000,
    vesting_end: 30_000,
    voters: [founder_key, voter_key],
    quorum: 2,
    exit_duration: 40_000,
  }

fn test_ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"abababababababababababababababababababababababababababababababab",
    output_index: index,
  }
}

fn test_campaign(status: Status) -> Datum {
  Campaign { id: identity(test_ref(0)), terms: test_terms, status }
}

fn test_position(claimed: Int, investor: VerificationKeyHash) -> Datum {
  Position {
    campaign_id: identity(test_ref(0)),
    id: identity(test_ref(1)),
    investor,
    principal: 20_000_001,
    claimed,
    reserve: 2_000_000,
  }
}

fn test_locked(datum: Datum, lovelace: Int) -> Output {
  let id = when datum is {
    Campaign { id, .. } -> id
    Position { id, .. } -> id
  }
  Output {
    address: address.from_script(test_policy),
    datum: InlineDatum(datum),
    value: assets.merge(
      assets.from_lovelace(lovelace),
      assets.from_asset(test_policy, id, 1),
    ),
    reference_script: None,
  }
}

fn test_payment(key: VerificationKeyHash, lovelace: Int) -> Output {
  Output {
    address: address.from_verification_key(key),
    datum: NoDatum,
    value: assets.from_lovelace(lovelace),
    reference_script: None,
  }
}

fn test_input(index: Int, output: Output) -> Input {
  Input { output_reference: test_ref(index), output }
}

fn test_campaign_input(status: Status) -> Input {
  test_input(10, test_locked(test_campaign(status), 3_000_000))
}

fn test_create() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [test_input(0, test_payment(founder_key, 10_000_000))],
    outputs: [test_locked(test_campaign(Original), 3_000_000)],
    extra_signatories: [founder_key],
    mint: assets.from_asset(test_policy, identity(test_ref(0)), 1),
    validity_range: interval.between(1_000, 9_000),
  }
}

fn test_deposit() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [test_input(1, test_payment(investor_key, 30_000_000))],
    reference_inputs: [test_campaign_input(Original)],
    outputs: [test_locked(test_position(0, investor_key), 22_000_001)],
    extra_signatories: [investor_key],
    mint: assets.from_asset(test_policy, identity(test_ref(1)), 1),
    validity_range: interval.between(1_000, 9_000),
  }
}

fn test_claim(status: Status) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      test_input(
        11,
        test_locked(test_position(2_000_000, investor_key), 20_000_001),
      ),
    ],
    reference_inputs: [test_campaign_input(status)],
    outputs: [
      test_locked(test_position(4_000_000, investor_key), 18_000_001),
      test_payment(founder_key, 2_000_000),
    ],
    extra_signatories: [founder_key],
    validity_range: interval.between(23_000, 24_000),
  }
}

const pending = PendingExit { snapshot: 24_000, deadline: 64_000 }

const accelerated = Accelerated { snapshot: 24_000, deadline: 64_000 }

fn test_approval() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [test_campaign_input(Original)],
    outputs: [test_locked(test_campaign(pending), 3_000_000)],
    extra_signatories: [founder_key, voter_key],
    validity_range: interval.between(23_000, 24_000),
  }
}

fn test_activation() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [test_campaign_input(pending)],
    outputs: [test_locked(test_campaign(accelerated), 3_000_000)],
    validity_range: interval.between(64_000, 65_000),
  }
}

fn test_exit(investor: VerificationKeyHash) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      test_input(
        11,
        test_locked(test_position(2_000_000, investor), 20_000_001),
      ),
    ],
    reference_inputs: [test_campaign_input(pending)],
    outputs: [
      test_payment(founder_key, 6_000_000),
      test_payment(investor, 14_000_001),
    ],
    extra_signatories: [investor],
    validity_range: interval.between(24_000, 25_000),
    mint: assets.from_asset(test_policy, identity(test_ref(1)), -1),
  }
}

fn test_spend(action: SpendAction, index: Int, tx: Transaction) -> Bool {
  expect [own, ..] = tx.inputs
  unrug.spend(Some(inline_datum(own.output)), action, test_ref(index), tx)
}

test campaign_creation() {
  unrug.mint(CreateCampaign { seed: test_ref(0) }, test_policy, test_create())
}

test seed_hash_matches_canonical_cbor_vector() {
  identity(test_ref(0)) == #"25d43aad349bd095ecfccad664d3796580d0a4d7368a16755942107b739dac9c"
}

test campaign_creation_requires_seed() fail {
  let tx = test_create()
  unrug.mint(
    CreateCampaign { seed: test_ref(0) },
    test_policy,
    Transaction { ..tx, inputs: [] },
  )
}

test campaign_creation_rejects_multiple_mint_entries() fail {
  let tx = test_create()
  let mint = assets.merge(
    tx.mint,
    assets.from_asset(test_policy, identity(test_ref(1)), 1),
  )
  unrug.mint(
    CreateCampaign { seed: test_ref(0) },
    test_policy,
    Transaction { ..tx, mint },
  )
}

test campaign_creation_rejects_duplicate_voters() fail {
  let tx = test_create()
  let terms = Terms { ..test_terms, voters: [founder_key, founder_key] }
  let datum = Campaign { id: identity(test_ref(0)), terms, status: Original }
  unrug.mint(
    CreateCampaign { seed: test_ref(0) },
    test_policy,
    Transaction { ..tx, outputs: [test_locked(datum, 3_000_000)] },
  )
}

test campaign_creation_rejects_invalid_schedule() fail {
  let tx = test_create()
  let terms = Terms { ..test_terms, vesting_start: test_terms.vesting_end }
  let datum = Campaign { id: identity(test_ref(0)), terms, status: Original }
  unrug.mint(
    CreateCampaign { seed: test_ref(0) },
    test_policy,
    Transaction { ..tx, outputs: [test_locked(datum, 3_000_000)] },
  )
}

test campaign_creation_rejects_exit_window_below_minimum() fail {
  let tx = test_create()
  let terms = Terms { ..test_terms, exit_duration: 9_999 }
  let datum = Campaign { id: identity(test_ref(0)), terms, status: Original }
  unrug.mint(
    CreateCampaign { seed: test_ref(0) },
    test_policy,
    Transaction { ..tx, outputs: [test_locked(datum, 3_000_000)] },
  )
}

test valid_deposit() {
  unrug.mint(Deposit { seed: test_ref(1) }, test_policy, test_deposit())
}

test deposit_rejects_funding_cutoff() fail {
  let tx = test_deposit()
  unrug.mint(
    Deposit { seed: test_ref(1) },
    test_policy,
    Transaction { ..tx, validity_range: interval.between(9_000, 10_000) },
  )
}

test deposit_requires_investor_signer() fail {
  let tx = test_deposit()
  unrug.mint(
    Deposit { seed: test_ref(1) },
    test_policy,
    Transaction { ..tx, extra_signatories: [founder_key] },
  )
}

test deposit_rejects_wrong_id() fail {
  let tx = test_deposit()
  let mint = assets.from_asset(test_policy, identity(test_ref(2)), 1)
  unrug.mint(
    Deposit { seed: test_ref(1) },
    test_policy,
    Transaction { ..tx, mint },
  )
}

test deposit_rejects_nonzero_claimed() fail {
  let tx = test_deposit()
  unrug.mint(
    Deposit { seed: test_ref(1) },
    test_policy,
    Transaction {
      ..tx,
      outputs: [test_locked(test_position(1, investor_key), 22_000_001)],
    },
  )
}

test deposit_rejects_underfunded_principal_or_reserve() fail {
  let tx = test_deposit()
  unrug.mint(
    Deposit { seed: test_ref(1) },
    test_policy,
    Transaction {
      ..tx,
      outputs: [test_locked(test_position(0, investor_key), 22_000_000)],
    },
  )
}

test deposit_rejects_ref_at_wrong_script_address() fail {
  let tx = test_deposit()
  let config = test_locked(test_campaign(Original), 3_000_000)
  let config = Output { ..config, address: address.from_script(voter_key) }
  unrug.mint(
    Deposit { seed: test_ref(1) },
    test_policy,
    Transaction { ..tx, reference_inputs: [test_input(10, config)] },
  )
}

test deposit_rejects_ref_without_correct_policy_asset() fail {
  let tx = test_deposit()
  let config = test_locked(test_campaign(Original), 3_000_000)
  let value = assets.merge(
    assets.from_lovelace(3_000_000),
    assets.from_asset(voter_key, identity(test_ref(0)), 1),
  )
  unrug.mint(
    Deposit { seed: test_ref(1) },
    test_policy,
    Transaction {
      ..tx,
      reference_inputs: [test_input(10, Output { ..config, value })],
    },
  )
}

test approval_by_fixed_quorum() {
  test_spend(Approve, 10, test_approval())
}

test approval_rejects_duplicate_or_ineligible_signers() fail {
  let tx = test_approval()
  test_spend(
    Approve,
    10,
    Transaction {
      ..tx,
      extra_signatories: [founder_key, founder_key, investor_key],
    },
  )
}

test approval_rejects_funding_in_progress() fail {
  let tx = test_approval()
  test_spend(
    Approve,
    10,
    Transaction { ..tx, validity_range: interval.between(9_999, 24_000) },
  )
}

test approval_rejects_maturity() fail {
  let tx = test_approval()
  test_spend(
    Approve,
    10,
    Transaction { ..tx, validity_range: interval.between(24_000, 30_000) },
  )
}

test approval_rejects_arbitrary_snapshot() fail {
  let tx = test_approval()
  let status = PendingExit { snapshot: 24_001, deadline: 64_001 }
  test_spend(
    Approve,
    10,
    Transaction {
      ..tx,
      outputs: [test_locked(test_campaign(status), 3_000_000)],
    },
  )
}

test approval_rejects_modified_terms() fail {
  let tx = test_approval()
  let terms = Terms { ..test_terms, exit_duration: 1 }
  let datum = Campaign { id: identity(test_ref(0)), terms, status: pending }
  test_spend(
    Approve,
    10,
    Transaction { ..tx, outputs: [test_locked(datum, 3_000_000)] },
  )
}

test approval_cannot_be_repeated() fail {
  let tx = test_approval()
  test_spend(
    Approve,
    10,
    Transaction { ..tx, inputs: [test_campaign_input(pending)] },
  )
}

test activation_at_deadline_is_permissionless() {
  test_spend(Activate, 10, test_activation())
}

test activation_cannot_straddle_deadline() fail {
  let tx = test_activation()
  test_spend(
    Activate,
    10,
    Transaction { ..tx, validity_range: interval.between(63_999, 65_000) },
  )
}

test founder_claim_at_lower_bound() {
  test_spend(Claim { amount: 2_000_000 }, 11, test_claim(Original))
}

test founder_claim_rejects_pre_vesting_range() fail {
  let tx = test_claim(Original)
  test_spend(
    Claim { amount: 2_000_000 },
    11,
    Transaction { ..tx, validity_range: interval.between(19_999, 24_000) },
  )
}

test founder_claim_cannot_spend_upper_bound_vesting() fail {
  let tx = test_claim(Original)
  test_spend(
    Claim { amount: 2_000_000 },
    11,
    Transaction { ..tx, validity_range: interval.between(21_999, 24_000) },
  )
}

test founder_claim_requires_founder_signer() fail {
  let tx = test_claim(Original)
  test_spend(
    Claim { amount: 2_000_000 },
    11,
    Transaction { ..tx, extra_signatories: [investor_key] },
  )
}

test founder_claim_requires_founder_payment() fail {
  let tx = test_claim(Original)
  expect [continuing, _] = tx.outputs
  test_spend(
    Claim { amount: 2_000_000 },
    11,
    Transaction {
      ..tx,
      outputs: [continuing, test_payment(investor_key, 2_000_000)],
    },
  )
}

test founder_claim_rejects_continuation_with_extra_assets() fail {
  let tx = test_claim(Original)
  expect [continuing, payout] = tx.outputs
  let value = assets.merge(
    continuing.value,
    assets.from_asset(voter_key, #"aa", 1),
  )
  test_spend(
    Claim { amount: 2_000_000 },
    11,
    Transaction { ..tx, outputs: [Output { ..continuing, value }, payout] },
  )
}

test founder_claim_rejects_changed_principal() fail {
  let tx = test_claim(Original)
  expect [continuing, payout] = tx.outputs
  expect Position { campaign_id, id, investor, principal, claimed, reserve } = inline_datum(
    continuing,
  )
  let datum = Position {
    campaign_id,
    id,
    investor,
    principal: principal + 1,
    claimed,
    reserve,
  }
  test_spend(
    Claim { amount: 2_000_000 },
    11,
    Transaction {
      ..tx,
      outputs: [Output { ..continuing, datum: InlineDatum(datum) }, payout],
    },
  )
}

test pending_claim_uses_frozen_entitlement() {
  let tx = test_claim(pending)
  test_spend(
    Claim { amount: 2_000_000 },
    11,
    Transaction { ..tx, validity_range: interval.between(31_000, 32_000) },
  )
}

test pending_claim_cannot_exceed_snapshot_cap() fail {
  let tx = test_claim(pending)
  let amount = 6_000_001
  let outputs = [
    test_locked(
      test_position(2_000_000 + amount, investor_key),
      20_000_001 - amount,
    ),
    test_payment(founder_key, amount),
  ]
  test_spend(
    Claim { amount },
    11,
    Transaction {
      ..tx,
      outputs,
      validity_range: interval.between(31_000, 32_000),
    },
  )
}

test exit_at_snapshot_needs_only_investor() {
  let tx = test_exit(investor_key)
  unrug.mint(BurnPosition, test_policy, tx) && test_spend(Exit, 11, tx)
}

test exit_requires_investor_signer() fail {
  let tx = test_exit(investor_key)
  test_spend(Exit, 11, Transaction { ..tx, extra_signatories: [founder_key] })
}

test exit_cannot_straddle_snapshot() fail {
  let tx = test_exit(investor_key)
  test_spend(
    Exit,
    11,
    Transaction { ..tx, validity_range: interval.between(23_999, 25_000) },
  )
}

test exit_cannot_reach_deadline() fail {
  let tx = test_exit(investor_key)
  test_spend(
    Exit,
    11,
    Transaction { ..tx, validity_range: interval.between(63_000, 64_000) },
  )
}

test exit_rejects_unbounded_range() fail {
  let tx = test_exit(investor_key)
  test_spend(
    Exit,
    11,
    Transaction { ..tx, validity_range: interval.entirely_after(24_000) },
  )
}

test exit_rejects_oversized_range() fail {
  let tx = test_exit(investor_key)
  let status = PendingExit { snapshot: 24_000, deadline: 200_000 }
  test_spend(
    Exit,
    11,
    Transaction {
      ..tx,
      reference_inputs: [test_campaign_input(status)],
      validity_range: interval.between(24_000, 144_001),
    },
  )
}

test exit_with_zero_unpaid_founder_entitlement() {
  let tx = test_exit(investor_key)
  test_spend(
    Exit,
    11,
    Transaction {
      ..tx,
      inputs: [
        test_input(
          11,
          test_locked(test_position(8_000_000, investor_key), 14_000_001),
        ),
      ],
      outputs: [test_payment(investor_key, 14_000_001)],
    },
  )
}

test exit_requires_full_investor_reserve() fail {
  let tx = test_exit(investor_key)
  test_spend(
    Exit,
    11,
    Transaction {
      ..tx,
      outputs: [
        test_payment(founder_key, 6_000_000),
        test_payment(investor_key, 12_000_001),
      ],
    },
  )
}

test exit_requires_full_founder_entitlement() fail {
  let tx = test_exit(investor_key)
  test_spend(
    Exit,
    11,
    Transaction {
      ..tx,
      outputs: [
        test_payment(founder_key, 5_999_999),
        test_payment(investor_key, 14_000_002),
      ],
    },
  )
}

test exit_requires_matching_burn() fail {
  let tx = test_exit(investor_key)
  test_spend(
    Exit,
    11,
    Transaction {
      ..tx,
      mint: assets.from_asset(test_policy, identity(test_ref(2)), -1),
    },
  )
}

test burn_without_position_input_rejected() fail {
  let tx = test_exit(investor_key)
  unrug.mint(BurnPosition, test_policy, Transaction { ..tx, inputs: [] })
}

test same_recipient_payouts_are_aggregated() {
  let tx = test_exit(founder_key)
  test_spend(
    Exit,
    11,
    Transaction { ..tx, outputs: [test_payment(founder_key, 20_000_001)] },
  )
}

test same_recipient_amount_cannot_count_twice() fail {
  let tx = test_exit(founder_key)
  test_spend(
    Exit,
    11,
    Transaction { ..tx, outputs: [test_payment(founder_key, 14_000_001)] },
  )
}

test mixed_position_and_campaign_spend_rejected() fail {
  let tx = test_exit(investor_key)
  expect [position] = tx.inputs
  test_spend(
    Exit,
    11,
    Transaction { ..tx, inputs: [position, test_campaign_input(pending)] },
  )
}

test more_than_one_position_input_rejected() fail {
  let tx = test_exit(investor_key)
  expect [position] = tx.inputs
  let second = test_input(
    12,
    test_locked(
      Position {
        campaign_id: identity(test_ref(0)),
        id: identity(test_ref(2)),
        investor: voter_key,
        principal: 4_000_000,
        claimed: 0,
        reserve: 2_000_000,
      },
      6_000_000,
    ),
  )
  test_spend(Exit, 11, Transaction { ..tx, inputs: [position, second] })
}

test position_spend_rejects_another_script_input() fail {
  let tx = test_exit(investor_key)
  expect [position] = tx.inputs
  let other = test_payment(voter_key, 10_000_000)
  let other = Output { ..other, address: address.from_script(voter_key) }
  test_spend(
    Exit,
    11,
    Transaction { ..tx, inputs: [position, test_input(12, other)] },
  )
}

fn test_settle(status: Status, lower: Int) -> Transaction {
  let tx = test_exit(investor_key)
  Transaction {
    ..tx,
    reference_inputs: [test_campaign_input(status)],
    outputs: [
      test_payment(founder_key, 18_000_001),
      test_payment(investor_key, 2_000_000),
    ],
    extra_signatories: [],
    validity_range: interval.between(lower, lower + 1_000),
  }
}

test original_settlement_at_maturity() {
  let tx = test_settle(Original, 30_000)
  unrug.mint(BurnPosition, test_policy, tx) && test_spend(Settle, 11, tx)
}

test accelerated_settlement_at_deadline() {
  let tx = test_settle(accelerated, 64_000)
  unrug.mint(BurnPosition, test_policy, tx) && test_spend(Settle, 11, tx)
}

test original_settlement_requires_maturity() fail {
  test_spend(Settle, 11, test_settle(Original, 29_999))
}

test pending_settlement_requires_activation() fail {
  test_spend(Settle, 11, test_settle(pending, 64_000))
}

test exit_preserves_principal_across_rounded_entitlements() {
  list.all(
    [1, 2, 7, 19, 20_000_001, 100_000_000_000],
    fn(principal) {
      list.all(
        [0, 9, 10, 11, 13, 16, 19, 20, 21, 40],
        fn(timestamp) {
          let elapsed = if timestamp < 10 {
            0
          } else if timestamp > 20 {
            10
          } else {
            timestamp - 10
          }
          let vested = vested_principal(principal, 10, 20, timestamp)
          vested == principal * elapsed / 10 && list.all(
            [0, vested / 2, vested],
            fn(claimed) {
              let unpaid = vested - claimed
              let refund = principal - vested
              unpaid >= 0 && refund >= 0 && claimed + unpaid + refund == principal
            },
          )
        },
      )
    },
  )
}

test conservative_snapshot_covers_earlier_claims_across_sampled_schedules() {
  list.all(
    list.range(1, 128),
    fn(sample) {
      let principal = 1 + sample * 7919 * 17929 % 1_000_000_007
      let duration = 1 + sample * 7993 % 997
      let latest_claim_time = sample * 6719 % 1200
      let snapshot = latest_claim_time + sample * 5347 % 997
      let previous = vested_principal(
        principal,
        100,
        100 + duration,
        latest_claim_time,
      )
      let frozen = vested_principal(principal, 100, 100 + duration, snapshot)
      let claimed = previous * ( sample % 11 ) / 10
      let founder_due = frozen - claimed
      let refund = principal - frozen
      and {
        previous <= frozen,
        founder_due >= 0,
        refund >= 0,
        claimed + founder_due + refund == principal,
      }
    },
  )
}
