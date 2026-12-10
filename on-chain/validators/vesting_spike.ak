use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address.{VerificationKey}
use cardano/assets
use cardano/transaction.{Output, OutputReference, Transaction}
use vesting

pub type Split {
  operator: VerificationKeyHash,
  beneficiary: VerificationKeyHash,
  refund: VerificationKeyHash,
  start: Int,
  end: Int,
}

fn paid_to(outputs: List<Output>, key: VerificationKeyHash) -> Int {
  list.foldl(
    outputs,
    0,
    fn(output, total) {
      if output.address.payment_credential == VerificationKey(key) {
        total + assets.lovelace_of(output.value)
      } else {
        total
      }
    },
  )
}

// Experimental terminal split of one ADA-only input.
validator vesting_spike {
  spend(
    datum: Option<Split>,
    _redeemer: Void,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(terms) = datum
    expect Some(own) = list.find(
      tx.inputs,
      fn(input) { input.output_reference == own_ref },
    )
    let credential = own.output.address.payment_credential
    let principal = assets.lovelace_of(own.output.value)
    expect Finite(now) = tx.validity_range.lower_bound.bound_type
    expect own.output.value == assets.from_lovelace(principal)
    expect
      list.count(
        tx.inputs,
        fn(input) { input.output.address.payment_credential == credential },
      ) == 1
    expect list.has(tx.extra_signatories, terms.operator)
    expect terms.beneficiary != terms.refund

    let vested = vesting.vested_principal(
      principal,
      terms.start,
      terms.end,
      now,
    )
    paid_to(tx.outputs, terms.beneficiary) == vested && paid_to(
      tx.outputs,
      terms.refund,
    ) == principal - vested
  }

  else(_) {
    fail
  }
}
