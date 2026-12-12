//// Shared checks of the binding rules (spec/lottery.md, "Roles",
//// "Binding rules" and "Time"). Every function returns a value instead of
//// failing on malformed input, so the rules can report False and tests can
//// sweep many mutations.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Inline, Pointer, Script, VerificationKey}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{
  Datum, InlineDatum, Input, Mint, Output, OutputReference, Spend, Transaction,
  ValidityRange,
}
use lotbill/encoding
use lotbill/types.{LotDatum, OrderDatum, PotDatum, ShardDatum}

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

// ---------- Roles ----------

/// The role of an output at this script: its datum if the asset and datum
/// agree (spec/lottery.md, "Roles"), None otherwise.
pub fn role_of(output: Output, policy: PolicyId) -> Option<LotDatum> {
  when output.datum is {
    InlineDatum(data) ->
      if data is datum: LotDatum {
        let own = dict.to_pairs(assets.tokens(output.value, policy))
        when datum is {
          PotDatum { terms, .. } ->
            if own == [Pair(terms.draw_id, 1)] {
              Some(datum)
            } else {
              None
            }
          ShardDatum { terms, index, .. } ->
            if index >= 0 && index < 256 && own == [
              Pair(encoding.shard_name(terms.draw_id, index), 1),
            ] {
              Some(datum)
            } else {
              None
            }
          OrderDatum { owner, .. } ->
            if own == [] && supported(owner) {
              Some(datum)
            } else {
              None
            }
        }
      } else {
        None
      }
    _ -> None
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

// ---------- Whole-transaction rules ----------

/// Every redeemer is for this script (a spend of one of `spent`, or its mint)
/// and equals `action` as Plutus data.
pub fn redeemers_agree(
  tx: Transaction,
  policy: PolicyId,
  action: Data,
  spent: List<OutputReference>,
) -> Bool {
  list.all(
    tx.redeemers,
    fn(entry) {
      let Pair(purpose, redeemer) = entry
      redeemer == action && when purpose is {
        Spend(ref) -> list.has(spent, ref)
        Mint(p) -> p == policy
        _ -> False
      }
    },
  )
}

/// The mint redeemer of this policy, if any.
pub fn mint_redeemer(tx: Transaction, policy: PolicyId) -> Option<Data> {
  pairs.get_first(tx.redeemers, Mint(policy))
}

/// Nothing but this script and key-controlled inputs takes part: no other
/// script input, no other minting policy, no withdrawal, certificate, vote or
/// proposal.
pub fn nothing_else(tx: Transaction, policy: PolicyId) -> Bool {
  and {
    list.all(
      tx.inputs,
      fn(i) {
        when i.output.address.payment_credential is {
          VerificationKey(_) -> True
          Script(h) -> h == policy
        }
      },
    ),
    list.all(
      assets.policies(tx.mint),
      fn(p) { p == policy || p == assets.ada_policy_id },
    ),
    tx.withdrawals == [],
    tx.certificates == [],
    tx.votes == [],
    tx.proposal_procedures == [],
  }
}

/// The transaction's mint as (policy, name, quantity), ignoring any ADA entry.
pub fn minted(tx: Transaction) -> List<(PolicyId, ByteArray, Int)> {
  list.filter(
    assets.flatten(tx.mint),
    fn(t) {
      let (p, _, _) = t
      p != assets.ada_policy_id
    },
  )
}

/// The transaction mints exactly `expected` (policy, name, quantity), sorted by name.
pub fn mint_is(tx: Transaction, expected: List<(PolicyId, ByteArray, Int)>) -> Bool {
  minted(tx) == expected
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

/// Output indexes named by a redeemer are pairwise distinct and non-negative.
pub fn distinct_indexes(ixs: List<Int>) -> Bool {
  list.all(ixs, fn(i) { i >= 0 }) && list.unique(ixs) == ixs
}

pub fn add_lovelace(value: Assets, amount: Int) -> Assets {
  assets.add(value, assets.ada_policy_id, assets.ada_asset_name, amount)
}
