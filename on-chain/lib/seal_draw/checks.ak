//// Shared checks of the SealDraw binding rules (spec/sealdraw-v3.md): time
//// bounds, supported addresses, signatures, exactly-named script inputs and
//// exact outputs. Every function returns a value instead of failing on
//// malformed input, so the rules can report False and tests can sweep many
//// mutations.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Inline, Pointer, Script, VerificationKey}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{
  Datum, Input, OutputReference, Transaction, ValidityRange,
}

// ---------- Time ----------

/// First millisecond at which the transaction can be valid; None if the lower
/// bound is not finite.
pub fn earliest(range: ValidityRange) -> Option<Int> {
  when range.lower_bound.bound_type is {
    Finite(t) ->
      if range.lower_bound.is_inclusive {
        Some(t)
      } else {
        Some(t + 1)
      }
    _ -> None
  }
}

/// Last millisecond at which the transaction can be valid; None if the upper
/// bound is not finite.
pub fn latest(range: ValidityRange) -> Option<Int> {
  when range.upper_bound.bound_type is {
    Finite(t) ->
      if range.upper_bound.is_inclusive {
        Some(t)
      } else {
        Some(t - 1)
      }
    _ -> None
  }
}

/// earliest ≥ t
pub fn starts_at_or_after(range: ValidityRange, t: Int) -> Bool {
  when earliest(range) is {
    Some(e) -> e >= t
    None -> False
  }
}

/// latest < t
pub fn ends_before(range: ValidityRange, t: Int) -> Bool {
  when latest(range) is {
    Some(l) -> l < t
    None -> False
  }
}

// ---------- Addresses ----------

/// A key payment credential with no stake credential or an inline one.
pub fn supported(address: Address) -> Bool {
  when address.payment_credential is {
    VerificationKey(_) ->
      when address.stake_credential is {
        None -> True
        Some(Inline(_)) -> True
        Some(Pointer { .. }) -> False
      }
    Script(_) -> False
  }
}

pub fn key_hash(address: Address) -> Option<VerificationKeyHash> {
  when address.payment_credential is {
    VerificationKey(h) -> Some(h)
    Script(_) -> None
  }
}

/// The address pots and shards are created at: this script, no stake credential.
pub fn state_address(policy: PolicyId) -> Address {
  Address { payment_credential: Script(policy), stake_credential: None }
}

pub fn signed_by(tx: Transaction, address: Address) -> Bool {
  when key_hash(address) is {
    Some(h) -> list.has(tx.extra_signatories, h)
    None -> False
  }
}

pub fn find_input(inputs: List<Input>, ref: OutputReference) -> Option<Input> {
  list.find(inputs, fn(i) { i.output_reference == ref })
}

/// Spent inputs whose payment credential is this script.
pub fn script_inputs(tx: Transaction, policy: PolicyId) -> List<Input> {
  list.filter(
    tx.inputs,
    fn(i) { i.output.address.payment_credential == Script(policy) },
  )
}

/// The spent script inputs are exactly `refs` (as a set, no duplicates).
pub fn script_inputs_are(
  tx: Transaction,
  policy: PolicyId,
  refs: List<OutputReference>,
) -> Bool {
  let spent = list.map(script_inputs(tx, policy), fn(i) { i.output_reference })
  list.length(spent) == list.length(refs) && list.all(
    refs,
    fn(r) { list.has(spent, r) },
  ) && list.unique(refs) == refs
}

/// The output at `ix` equals the required address, value and datum and has no
/// reference script.
pub fn output_is(
  tx: Transaction,
  ix: Int,
  address: Address,
  value: Assets,
  datum: Datum,
) -> Bool {
  when list.at(tx.outputs, ix) is {
    Some(o) -> and {
        o.address == address,
        o.value == value,
        o.datum == datum,
        o.reference_script == None,
      }
    None -> False
  }
}
