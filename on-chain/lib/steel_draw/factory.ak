//// Steel Draw pilot factory (TEST-ADA, Preprod only; spec/steel-draw-pilot.md,
//// section 2). Applied with one bootstrap out-ref only, so its hash is known
//// before the draw validator is applied with it: no cycle. Bootstrap spends
//// that out-ref and mints the one factory token into the factory's own
//// address with remaining = 8 and admissions ending seven days after the
//// bootstrap's lower bound. Each Create spends the factory once, decrements
//// `remaining` and keeps the token, value and other fields. Nothing resets
//// the counter or moves the token elsewhere; no key is needed after bootstrap.

use aiken/collection/dict
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Script, from_script}
use cardano/assets
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction, find_input}
use lotbill/checks
use steel_draw/draw.{FactoryState, factory_token, preset}

pub const capacity = 8

pub const admissions_ms = 604_800_000

fn own_outputs(tx: Transaction, f: ByteArray) -> List<Output> {
  list.filter(tx.outputs, fn(o) { o.address.payment_credential == Script(f) })
}

/// Mint: exactly one token, only in the transaction that spends `bootstrap`,
/// into one output at this script's address holding ADA and that token only.
pub fn bootstrap(
  boot: OutputReference,
  f: ByteArray,
  tx: Transaction,
) -> Bool {
  expect Some(first) = checks.earliest(tx.validity_range)
  expect [out] = own_outputs(tx, f)
  expect InlineDatum(data) = out.datum
  expect state: FactoryState = data
  and {
    find_input(tx.inputs, boot) != None,
    tx.mint == assets.from_asset(f, factory_token, 1),
    out.address == from_script(f),
    assets.quantity_of(out.value, f, factory_token) == 1,
    assets.without_lovelace(out.value) == assets.from_asset(f, factory_token, 1),
    out.reference_script == None,
    state.preset == preset,
    state.remaining == capacity,
    state.admissions_end == first + admissions_ms,
    bytearray.length(state.draw_policy) == 28,
  }
}

/// Spend: one admission. The draw policy named in the state must mint in
/// this transaction (so its Create runs); the factory continues unchanged
/// except for `remaining`.
/// The draw policy mints exactly what Create mints: one pot token (a 24-byte
/// draw id) and its node token (draw id ‖ 0x0001), one each. No other
/// action mints a pot token, so a Fill, Begin or burn cannot spend an admission.
fn creates_one_draw(tx: Transaction, draw_policy: ByteArray) -> Bool {
  when dict.to_pairs(assets.tokens(tx.mint, draw_policy)) is {
    [Pair(pot, 1), Pair(node, 1)] ->
      bytearray.length(pot) == 24 && node == bytearray.concat(pot, #"0001")
    _ -> False
  }
}

pub fn admit(own: Output, f: ByteArray, tx: Transaction) -> Bool {
  expect InlineDatum(data) = own.datum
  expect state: FactoryState = data
  expect [out] = own_outputs(tx, f)
  and {
    assets.quantity_of(own.value, f, factory_token) == 1,
    list.length(
      list.filter(
        tx.inputs,
        fn(i) { i.output.address.payment_credential == Script(f) },
      ),
    ) == 1,
    state.remaining > 0,
    checks.ends_before(tx.validity_range, state.admissions_end),
    creates_one_draw(tx, state.draw_policy),
    out.address == own.address,
    out.value == own.value,
    out.reference_script == None,
    out.datum == InlineDatum(FactoryState { ..state, remaining: state.remaining - 1 }),
  }
}
