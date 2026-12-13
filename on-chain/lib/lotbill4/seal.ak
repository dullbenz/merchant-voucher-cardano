//// Voluntary entropy during the local devnet's 30-second seal window.
//// This is a different policy. The original escrow, replay and Preprod
//// fixtures have no Contribute action.

use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets
use cardano/transaction.{InlineDatum, NoDatum, Output, OutputReference, Transaction}
use lotbill/checks
use lotbill2/settle.{Node, Order, Step}

pub const window_ms = 30_000

// Preserve all four existing tags. No app-specific key or required contribution.
pub type Spend {
  Delegate
  Merge
  Progress(Step)
  Cancel
  Contribute(ByteArray)
}

pub fn mix(acc: ByteArray, nonce: ByteArray) -> ByteArray {
  "LOTBILL/v4/contribution"
    |> bytearray.concat(acc)
    |> bytearray.concat(nonce)
    |> blake2b_256
}

fn contribute(tx: Transaction, p: ByteArray, own: Output, nonce: ByteArray) -> Bool {
  // The root's original accumulator already commits to magic, policy, draw
  // and node. Only Fill can add tickets and it ends strictly before close.
  let node = settle.read_node(own, p)
  let close = node.terms.close
  let out = Node { ..node, acc: mix(node.acc, nonce) }
  and {
    node.h == 1,
    node.merged == None,
    bytearray.length(nonce) == 32,
    checks.starts_at_or_after(tx.validity_range, close),
    checks.ends_before(tx.validity_range, close + window_ms),
    checks.output_is(tx, 0, own.address, own.value, InlineDatum(out)),
  }
}

// Same delegate / solo-spend discipline as settle.spend_handler. All mint
// transitions and the complete proof verifier are shared with that policy.
pub fn spend(action: Spend, r: OutputReference, tx: Transaction) -> Bool {
  let own = settle.at(tx, r)
  expect Script(p) = own.address.payment_credential
  if action == Delegate {
    !list.is_empty(assets.flatten(tx.mint)) && list.has(assets.policies(tx.mint), p)
  } else {
    expect assets.is_zero(tx.mint) && checks.script_inputs_are(tx, p, [r])
    when action is {
      Contribute(nonce) -> contribute(tx, p, own, nonce)
      Merge -> {
        let node = settle.read_node(own, p)
        checks.starts_at_or_after(tx.validity_range, node.terms.close + window_ms)
          && settle.check_merge(tx, p, own)
      }
      Progress(step) -> settle.check_step(tx, p, own, step)
      Cancel -> {
        expect InlineDatum(data) = own.datum
        expect o: Order = data
        checks.signed_by(tx, o.holder) && own.value == assets.from_lovelace(
          o.qty * o.terms.price + 3_000_000,
        ) && checks.output_is(tx, 0, o.holder, own.value, NoDatum)
      }
      _ -> False
    }
  }
}
