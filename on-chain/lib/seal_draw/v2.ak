//// SealDraw V2 (TEST-ADA, Preprod only; spec/seal-draw-v2.md). A separate
//// deployment beside the pilot. Only factory admission and Create differ from
//// lib/seal_draw/draw: every other transition (fill, seal, verification,
//// settle, sweep, claim, refund, close, reclaim, cancel, burn) is the pilot's
//// own function, unchanged, so the pilot validators stay byte-identical.
////
//// - The factory is a one-shot authentic token that Create *references*. It is
////   never spent: no lifetime count, no admission expiry, no global contention.
////   New draws stop only through this deployment's own Settings pause.
//// - Ticket capacity is the creator's choice in [1, max_tickets]. max_tickets is
////   the receipt encoding's real bound (below), not a product limit.

use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Script, from_script}
use cardano/assets
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction}
use lotbill/checks
use protocol_settings
use seal_draw/draw.{
  Action, Begin, BurnLosing, Claim, Close, Config, Create, Discard, Fill, Node,
  Open, Pot, Reclaim, Refund, Settle, Sweep, Terms, factory_token, iterations,
  node_deposit, pot_deposit, price, receipt_ada, sale_ms, seal_ms, seed,
  timeout_ms,
}
use seal_draw/encoding.{acc0, draw_id_of, node_name}

pub const preset = 2

/// Receipt names store the zero-based ticket index in 3 bytes
/// (encoding.receipt_name: be3(start)), so the last representable index is
/// 2^24 - 1 = 16_777_215 and a draw can issue at most 2^24 = 16_777_216
/// tickets. Fill names ticket `sold` and requires sold < max_issued, so
/// max_issued = 2^24 lets indexes 0 .. 2^24 - 1 be issued and never asks the
/// encoder for 2^24. Node digest and transcript use be4(sold), wider still.
/// Value bound: node lovelace = node_deposit + 2^24 * price
/// = 83_886_083_000_000, far below the ledger's 2^64 - 1 per output.
pub const max_tickets = 16_777_216

/// The V2 factory datum: no counter, no deadline.
pub type FactoryV2 {
  draw_policy: ByteArray,
  preset: Int,
}

fn own_outputs(tx: Transaction, f: ByteArray) -> List<Output> {
  list.filter(tx.outputs, fn(o) { o.address.payment_credential == Script(f) })
}

/// Factory mint: exactly one token, only in the transaction that spends
/// `boot`, into one output at the factory address holding ADA and that token.
pub fn bootstrap(boot: OutputReference, f: ByteArray, tx: Transaction) -> Bool {
  expect [out] = own_outputs(tx, f)
  expect InlineDatum(data) = out.datum
  expect state: FactoryV2 = data
  and {
    transaction.find_input(tx.inputs, boot) != None,
    tx.mint == assets.from_asset(f, factory_token, 1),
    out.address == from_script(f),
    assets.without_lovelace(out.value) == assets.from_asset(f, factory_token, 1),
    out.reference_script == None,
    state.preset == preset,
    bytearray.length(state.draw_policy) == 28,
  }
}

/// Terms of preset 2: the pilot's price, deposits, VDF iterations and
/// schedule; only the capacity is the creator's.
pub fn terms_v2(
  draw_id: ByteArray,
  creator: address.Address,
  close: Int,
  max_issued: Int,
) -> Terms {
  Terms {
    draw_id,
    creator,
    preset,
    price,
    receipt_ada,
    seed,
    pot_deposit,
    node_deposit,
    iterations,
    max_issued,
    close,
    seal_end: close + seal_ms,
    refund_at: close + timeout_ms,
  }
}

fn reference(tx: Transaction, r: OutputReference) -> Output {
  expect Some(input) = transaction.find_input(tx.reference_inputs, r)
  input.output
}

/// Anyone with a supported key address creates a draw from a fresh input it
/// controls, referencing (not spending) the authentic V2 factory.
pub fn create(
  tx: Transaction,
  p: ByteArray,
  c: Config,
  t: Terms,
  r: OutputReference,
  f: OutputReference,
) -> Bool {
  let draw = t.draw_id
  expect Some(first) = checks.earliest(tx.validity_range)
  let factory = reference(tx, f)
  expect InlineDatum(fd) = factory.datum
  expect state: FactoryV2 = fd
  expect Some(seed_input) = transaction.find_input(tx.inputs, r)
  let params = protocol_settings.read(tx, c.settings_policy, c.settings_name)
  and {
    checks.script_inputs_are(tx, p, []),
    factory.address == from_script(c.factory),
    assets.quantity_of(factory.value, c.factory, factory_token) == 1,
    state.draw_policy == p,
    state.preset == preset,
    !params.pause_new_draws,
    price >= params.min_ticket_price,
    t.max_issued >= 1,
    t.max_issued <= max_tickets,
    checks.supported(t.creator),
    t.creator == seed_input.output.address,
    checks.signed_by(tx, t.creator),
    draw == draw_id_of(r),
    t == terms_v2(draw, t.creator, first + sale_ms, t.max_issued),
    checks.ends_before(tx.validity_range, t.close),
    tx.mint == (
      assets.from_asset(p, draw, 1) |> assets.add(p, node_name(draw), 1)
    ),
    checks.output_is(
      tx,
      0,
      from_script(p),
      assets.from_lovelace(pot_deposit + seed) |> assets.add(p, draw, 1),
      InlineDatum(Pot(t, Open, True)),
    ),
    checks.output_is(
      tx,
      1,
      from_script(p),
      assets.from_lovelace(node_deposit) |> assets.add(p, node_name(draw), 1),
      InlineDatum(Node(t, 0, 0, acc0(c.magic, p, draw), 0, None)),
    ),
  }
}

pub fn mint_handler(
  c: Config,
  action: Action,
  p: ByteArray,
  tx: Transaction,
) -> Bool {
  when action is {
    Create(t, r, f) -> create(tx, p, c, t, r, f)
    Fill(n, o) -> draw.fill(tx, p, n, o)
    Begin(v, r) -> draw.begin(tx, p, c.magic, v, r)
    Settle(r, s) -> draw.settle(tx, p, c.magic, r, s)
    Discard(s) -> draw.discard(tx, p, s)
    Sweep(r, n) -> draw.sweep(tx, p, r, n)
    Claim(r, s, name) -> draw.claim(tx, p, r, s, name)
    Refund(n, s, name) -> draw.refund(tx, p, n, s, name)
    Close(r, n) -> draw.close(tx, p, r, n)
    Reclaim(r) -> draw.reclaim(tx, p, r)
    BurnLosing(r, name) -> draw.burn_losing(tx, p, r, name)
  }
}
