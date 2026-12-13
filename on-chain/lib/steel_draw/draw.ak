//// Steel Draw pilot draw validator (TEST-ADA, Preprod only; spec/steel-draw-pilot.md).
//// One script is both the minting policy and the spend script of pots,
//// nodes, orders, receipts and verification states. Creation needs the
//// authentic factory input (lib/steel_draw/factory) and authentic, unpaused
//// Settings; every other action is open to anyone or to the current holder
//// of the relevant token. The verification arithmetic is the LotBill v2
//// joint VDF check (lotbill2/signed, lotbill2/classgroup) over a STEELDRAW/v1
//// transcript. T = 1024: this shows verification, not production fairness.

use aiken/builtin
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/math
use aiken/primitive/bytearray
use cardano/address.{Address, Script, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, NoDatum, Output, OutputReference, Transaction, find_input,
}
use lotbill/checks
use lotbill2/classgroup.{is_reduced}
use lotbill2/encoding2.{Form, be, ser_form}
use lotbill2/signed.{Remaining}
use protocol_settings
use steel_draw/encoding.{
  acc0, draw_id_of, fill_acc, node_digest, node_name, receipt_index,
  receipt_name, seal_acc, transcript_root, verify_name, winner_index,
}

// ---------- Pilot preset 1 (fixed; checked at creation) ----------

pub const preset = 1

pub const price = 5_000_000

pub const receipt_ada = 3_000_000

pub const seed = 3_000_000

pub const pot_deposit = 8_000_000

pub const node_deposit = 3_000_000

pub const verify_deposit = 12_000_000

pub const iterations = 1024

pub const max_issued = 8

/// Sale: close C is 15 minutes after the creation's lower bound.
pub const sale_ms = 900_000

/// Contributions are admitted in [C, C + 3 min).
pub const seal_ms = 180_000

/// Refund deadline R = C + 120 min.
pub const timeout_ms = 7_200_000

/// Name of the factory's unique token (under the factory policy).
pub const factory_token = "STEELDRAW/v1/factory"

// ---------- Datums and redeemers ----------

/// Applied parameters: the factory script hash (its NFT policy and address),
/// the Settings NFT and the network magic bound into every transcript.
pub type Config {
  factory: ByteArray,
  settings_policy: ByteArray,
  settings_name: ByteArray,
  magic: Int,
}

/// Immutable terms, copied into the pot, the node and every Verify state.
pub type Terms {
  draw_id: ByteArray,
  creator: Address,
  preset: Int,
  price: Int,
  receipt_ada: Int,
  seed: Int,
  pot_deposit: Int,
  node_deposit: Int,
  iterations: Int,
  max_issued: Int,
  close: Int,
  seal_end: Int,
  refund_at: Int,
}

/// The factory datum (lib/steel_draw/factory reads the same shape).
pub type FactoryState {
  draw_policy: ByteArray,
  preset: Int,
  remaining: Int,
  admissions_end: Int,
}

pub type Status {
  Open
  Settled { winner: Int, total: Int, root: ByteArray, y: ByteArray }
  Claimed { holder: Address, total: Int }
}

/// `node_live` is True while the node token exists (until Sweep or Close).
pub type Pot {
  terms: Terms,
  status: Status,
  node_live: Bool,
}

pub type Node {
  terms: Terms,
  sold: Int,
  refunded: Int,
  acc: ByteArray,
  contributions: Int,
  frozen: Option<ByteArray>,
}

/// A buyer's order: exactly price + receipt_ada lovelace and no token at
/// this script's address. Fill sends the receipt to `holder`; Cancel returns
/// the whole value to `owner`.
pub type Order {
  draw_id: ByteArray,
  owner: Address,
  holder: Address,
}

pub type Phase {
  DiscCheck { counter: Int, rounds: Int }
  EllCheck { counter: Int, rounds: Int }
  Exp { acc: Form, bit: Int, l: Int, r: Int, table: Option<(Form, Form)> }
  Done
}

pub type Verify {
  terms: Terms,
  root: ByteArray,
  total: Int,
  y: Form,
  proof: Form,
  disc: Int,
  ell: Int,
  phase: Phase,
  anchor: OutputReference,
  starter: Address,
}

pub type Step {
  output_index: Int,
  n: Int,
  hints: Data,
}

/// Mint redeemer: every action that mints or burns under this policy.
pub type Action {
  Create { t: Terms, seed_ref: OutputReference, factory_ref: OutputReference }
  Fill { node_ref: OutputReference, order_ref: OutputReference }
  Begin { proof: Verify, anchor: OutputReference }
  Settle { pot_ref: OutputReference, verify_ref: OutputReference }
  Discard { verify_ref: OutputReference }
  Sweep { pot_ref: OutputReference, node_ref: OutputReference }
  Claim { pot_ref: OutputReference, receipt_ref: OutputReference, name: ByteArray }
  Refund { node_ref: OutputReference, receipt_ref: OutputReference, name: ByteArray }
  Close { pot_ref: OutputReference, node_ref: OutputReference }
  Reclaim { pot_ref: OutputReference }
  BurnLosing { receipt_ref: OutputReference, name: ByteArray }
}

/// Spend redeemer. Delegate: the mint handler checks the whole transaction.
pub type SpendAction {
  Delegate
  Contribute { nonce: ByteArray }
  Merge
  Progress(Step)
  Cancel
}

// ---------- Candidate primes (copied from lotbill3/demo: prover domains) ----------

fn expand(stem: ByteArray, wide: Bool) -> Int {
  let lo =
    bytearray.concat(
      blake2b_256(bytearray.concat(stem, #"00")),
      blake2b_256(bytearray.concat(stem, #"01")),
    )
  let bs =
    if wide {
      lo
        |> bytearray.concat(blake2b_256(bytearray.concat(stem, #"02")))
        |> bytearray.concat(blake2b_256(bytearray.concat(stem, #"03")))
    } else {
      bytearray.take(lo, 33)
    }
  bytearray.to_int_big_endian(bs)
}

fn candidate(prefix: ByteArray, i: Int, wide: Bool, top: Int) -> Int {
  let h = expand(bytearray.concat(prefix, be(i, 4)), wide)
  let modulus =
    if wide {
      8
    } else {
      2
    }
  h % top - h % modulus + top + modulus - 1
}

fn odd_part(t: Int, s: Int) -> (Int, Int) {
  if t % 2 == 1 {
    (t, s)
  } else {
    odd_part(t / 2, s + 1)
  }
}

fn repeated(x: Int, n: Int, s: Int) -> Bool {
  if x == n - 1 {
    True
  } else if s <= 1 || x == 1 {
    False
  } else {
    repeated(x * x % n, n, s - 1)
  }
}

fn mr(n: Int, base: Int, odd: Int, s: Int) -> Bool {
  let x = builtin.exp_mod_integer(base, odd, n)
  x == 1 || repeated(x, n, s)
}

fn earlier(
  prefix: ByteArray,
  wide: Bool,
  top: Int,
  i: Int,
  hints: List<Int>,
) -> Int {
  when hints is {
    [] -> i
    [h, ..rest] -> {
      let n = candidate(prefix, i, wide, top)
      expect
        if h > 0 {
          h > 1 && h < n && n % h == 0
        } else {
          let (odd, s) = odd_part(n - 1, 0)
          -h >= 2 && -h <= n - 2 && !mr(n, -h, odd, s)
        }
      earlier(prefix, wide, top, i + 1, rest)
    }
  }
}

fn selected(
  stem: ByteArray,
  wide: Bool,
  n: Int,
  odd: Int,
  s: Int,
  k: Int,
  end: Int,
) -> Bool {
  if k == end {
    True
  } else {
    let prefix =
      stem |> bytearray.concat(be(k, 4)) |> bytearray.concat(#"00000000")
    let base = 2 + expand(prefix, wide) % ( n - 3 )
    mr(n, base, odd, s) && selected(stem, wide, n, odd, s, k + 1, end)
  }
}

fn check_primes(
  state: Verify,
  step: Step,
  wide: Bool,
  counter: Int,
  done: Int,
) -> Phase {
  expect hints: List<Int> = step.hints
  let prefix =
    if wide {
      bytearray.concat("LOTBILL/v2/disc", state.root)
    } else {
      let b =
        if state.y.b < 0 {
          math.pow2(520) + state.y.b
        } else {
          state.y.b
        }
      "LOTBILL/v2/ell"
        |> bytearray.concat(be(2, 65))
        |> bytearray.concat(be(1, 65))
        |> bytearray.concat(be(state.y.a, 65))
        |> bytearray.concat(be(b, 65))
    }
  let top =
    if wide {
      math.pow2(1023)
    } else {
      math.pow2(263)
    }
  let i = earlier(prefix, wide, top, counter, hints)
  let end = done + step.n
  expect and {
      step.n >= 0,
      end <= 32,
      i > counter || step.n > 0,
      done == 0 || i == counter,
    }
  expect
    if step.n > 0 {
      let n =
        if wide {
          -state.disc
        } else {
          state.ell
        }
      let (odd, s) = odd_part(n - 1, 0)
      let width =
        if wide {
          128
        } else {
          33
        }
      let stem = bytearray.concat("LOTBILL/v2/mr", be(n, width))
      candidate(prefix, i, wide, top) == n && selected(
        stem,
        wide,
        n,
        odd,
        s,
        done,
        end,
      )
    } else {
      True
    }
  if end < 32 {
    if wide {
      DiscCheck(i, end)
    } else {
      EllCheck(i, end)
    }
  } else if wide {
    EllCheck(0, 0)
  } else {
    Exp(
      Form(1, 1),
      264,
      state.ell,
      builtin.exp_mod_integer(2, state.terms.iterations, state.ell),
      None,
    )
  }
}

pub fn advance(state: Verify, step: Step) -> Phase {
  when state.phase is {
    DiscCheck(i, k) -> check_primes(state, step, True, i, k)
    EllCheck(i, k) -> check_primes(state, step, False, i, k)
    Exp(acc, bit, l, t, table) -> {
      let r = builtin.exp_mod_integer(2, state.terms.iterations, state.ell)
      let (next, bases) =
        signed.signed_step(
          state.disc,
          state.ell,
          r,
          state.proof,
          Remaining(acc, bit, l, t),
          table,
          step.hints,
        )
      expect next.bit == bit - step.n
      if next.bit == -1 {
        expect next.acc == state.y
        Done
      } else {
        Exp(next.acc, next.bit, next.ell_left, next.r_left, Some(bases))
      }
    }
    Done -> fail
  }
}

// ---------- Transaction helpers ----------

fn tagged(amount: Int, p: ByteArray, name: ByteArray) -> assets.Assets {
  assets.from_lovelace(amount) |> assets.add(p, name, 1)
}

fn at(tx: Transaction, r: OutputReference) -> Output {
  expect Some(input) = find_input(tx.inputs, r)
  input.output
}

fn emit(
  tx: Transaction,
  i: Int,
  p: ByteArray,
  name: ByteArray,
  amount: Int,
  data: Data,
) -> Bool {
  checks.output_is(
    tx,
    i,
    from_script(p),
    tagged(amount, p, name),
    InlineDatum(data),
  )
}

fn pay(tx: Transaction, i: Int, address: Address, amount: Int) -> Bool {
  checks.output_is(tx, i, address, assets.from_lovelace(amount), NoDatum)
}

fn ref(tx: Transaction, p: ByteArray, name: ByteArray) -> Output {
  expect Some(i) =
    list.find(
      tx.reference_inputs,
      fn(input) { assets.quantity_of(input.output.value, p, name) == 1 },
    )
  expect i.output.address == from_script(p)
  i.output
}

fn read_pot(o: Output, p: ByteArray) -> Pot {
  expect InlineDatum(data) = o.datum
  expect pot: Pot = data
  expect and {
      o.address == from_script(p),
      bytearray.length(pot.terms.draw_id) == 24,
      assets.quantity_of(o.value, p, pot.terms.draw_id) == 1,
    }
  pot
}

fn read_node(o: Output, p: ByteArray) -> Node {
  expect InlineDatum(data) = o.datum
  expect node: Node = data
  expect
    o.address == from_script(p) && assets.quantity_of(
      o.value,
      p,
      node_name(node.terms.draw_id),
    ) == 1
  node
}

fn read_verify(o: Output, p: ByteArray) -> (Verify, ByteArray) {
  expect InlineDatum(data) = o.datum
  expect v: Verify = data
  let name = verify_name(p, v.terms.draw_id, v.anchor)
  expect
    o.address == from_script(p) && o.value == tagged(verify_deposit, p, name)
  (v, name)
}

/// Lovelace a node holds: its reserve plus the principal of unrefunded tickets.
fn node_value(t: Terms, sold: Int, refunded: Int) -> Int {
  t.node_deposit + ( sold - refunded ) * t.price
}

fn pot_output(tx: Transaction, p: ByteArray, amount: Int, pot: Pot) -> Bool {
  emit(tx, 0, p, pot.terms.draw_id, amount, pot)
}

fn node_output(tx: Transaction, p: ByteArray, i: Int, node: Node) -> Bool {
  emit(
    tx,
    i,
    p,
    node_name(node.terms.draw_id),
    node_value(node.terms, node.sold, node.refunded),
    node,
  )
}

/// The current holder of a token: the input holding it, whose key signs;
/// the transaction burns exactly that token.
fn holder_of(
  tx: Transaction,
  p: ByteArray,
  r: OutputReference,
  name: ByteArray,
) -> Address {
  let input = at(tx, r)
  expect checks.signed_by(tx, input.address)
  expect
    assets.quantity_of(input.value, p, name) == 1 && tx.mint == assets.from_asset(
      p,
      name,
      -1,
    )
  input.address
}

// ---------- Creation ----------

/// Terms of preset 1 for a draw closing at `close`.
pub fn preset_terms(draw_id: ByteArray, creator: Address, close: Int) -> Terms {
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

/// Anyone with a supported key address creates a draw from a fresh input it
/// controls, spending the authentic factory (which counts the admission).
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
  let factory = at(tx, f)
  expect InlineDatum(fd) = factory.datum
  expect state: FactoryState = fd
  let params = protocol_settings.read(tx, c.settings_policy, c.settings_name)
  and {
    checks.script_inputs_are(tx, p, []),
    factory.address.payment_credential == Script(c.factory),
    assets.quantity_of(factory.value, c.factory, factory_token) == 1,
    state.draw_policy == p,
    state.preset == preset,
    !params.pause_new_draws,
    price >= params.min_ticket_price,
    checks.supported(t.creator),
    t.creator == at(tx, r).address,
    checks.signed_by(tx, t.creator),
    draw == draw_id_of(r),
    t == preset_terms(draw, t.creator, first + sale_ms),
    checks.ends_before(tx.validity_range, t.close),
    tx.mint == (
      assets.from_asset(p, draw, 1) |> assets.add(p, node_name(draw), 1)
    ),
    pot_output(tx, p, pot_deposit + seed, Pot(t, Open, True)),
    node_output(tx, p, 1, Node(t, 0, 0, acc0(c.magic, p, draw), 0, None)),
  }
}

// ---------- Sale ----------

/// Anyone fills a valid order before close: the node issues the next ticket
/// to the order's holder, with the receipt ADA, and commits the order's
/// out-ref. The order's whole value is used, so nothing is left behind.
pub fn fill(
  tx: Transaction,
  p: ByteArray,
  n: OutputReference,
  o: OutputReference,
) -> Bool {
  let node = read_node(at(tx, n), p)
  let t = node.terms
  let order_out = at(tx, o)
  expect InlineDatum(od) = order_out.datum
  expect order: Order = od
  let name = receipt_name(t.draw_id, node.sold)
  let updated =
    Node { ..node, sold: node.sold + 1, acc: fill_acc(node.acc, name, o) }
  and {
    checks.script_inputs_are(tx, p, [n, o]),
    order_out.address == from_script(p),
    order_out.value == assets.from_lovelace(t.price + t.receipt_ada),
    order.draw_id == t.draw_id,
    checks.supported(order.owner),
    checks.supported(order.holder),
    node.frozen == None,
    node.sold < t.max_issued,
    checks.ends_before(tx.validity_range, t.close),
    tx.mint == assets.from_asset(p, name, 1),
    node_output(tx, p, 0, updated),
    checks.output_is(tx, 1, order.holder, tagged(t.receipt_ada, p, name), NoDatum),
  }
}

// ---------- Spend-side transitions (no mint) ----------

/// Anyone adds a 32-byte nonce to the open node in [close, seal_end).
pub fn check_contribute(
  tx: Transaction,
  p: ByteArray,
  own: Output,
  nonce: ByteArray,
) -> Bool {
  let node = read_node(own, p)
  let t = node.terms
  let out =
    Node {
      ..node,
      acc: seal_acc(node.acc, nonce),
      contributions: node.contributions + 1,
    }
  and {
    bytearray.length(nonce) == 32,
    node.frozen == None,
    checks.starts_at_or_after(tx.validity_range, t.close),
    checks.ends_before(tx.validity_range, t.seal_end),
    checks.output_is(tx, 0, own.address, own.value, InlineDatum(out)),
  }
}

/// Anyone freezes the node from seal_end on.
pub fn check_merge(tx: Transaction, p: ByteArray, own: Output) -> Bool {
  let node = read_node(own, p)
  let out =
    Node {
      ..node,
      frozen: Some(node_digest(node.acc, node.sold, node.contributions)),
    }
  and {
    node.frozen == None,
    checks.starts_at_or_after(tx.validity_range, node.terms.seal_end),
    checks.output_is(tx, 0, own.address, own.value, InlineDatum(out)),
  }
}

pub fn check_step(tx: Transaction, p: ByteArray, own: Output, step: Step) -> Bool {
  let (old, _) = read_verify(own, p)
  let t = old.terms
  let pot = read_pot(ref(tx, p, t.draw_id), p)
  let new_state = Verify { ..old, phase: advance(old, step) }
  and {
    pot.terms == t,
    pot.status == Open,
    checks.starts_at_or_after(tx.validity_range, t.seal_end),
    checks.ends_before(tx.validity_range, t.refund_at),
    checks.output_is(
      tx,
      step.output_index,
      own.address,
      own.value,
      InlineDatum(new_state),
    ),
  }
}

/// The order's owner takes the whole value back, at any time. Only a UTxO
/// with an Order datum and no token of this policy is an order.
pub fn check_cancel(tx: Transaction, p: ByteArray, own: Output) -> Bool {
  expect InlineDatum(data) = own.datum
  expect o: Order = data
  and {
    checks.signed_by(tx, o.owner),
    !list.has(assets.policies(own.value), p),
    checks.output_is(tx, 0, o.owner, own.value, NoDatum),
  }
}

// ---------- Verification and settlement ----------

pub fn begin(
  tx: Transaction,
  p: ByteArray,
  magic: Int,
  v: Verify,
  r: OutputReference,
) -> Bool {
  let t = v.terms
  let pot = read_pot(ref(tx, p, t.draw_id), p)
  let node = read_node(ref(tx, p, node_name(t.draw_id)), p)
  expect Some(digest) = node.frozen
  let anchor = at(tx, r)
  let name = verify_name(p, t.draw_id, r)
  and {
    checks.script_inputs_are(tx, p, []),
    checks.supported(anchor.address),
    node.terms == t,
    v.anchor == r,
    v.starter == anchor.address,
    pot.terms == t,
    pot.status == Open,
    node.sold > 0,
    v.total == node.sold,
    v.root == transcript_root(magic, p, t.draw_id, digest, node.sold),
    v.phase == DiscCheck(0, 0),
    is_reduced(v.disc, v.proof),
    is_reduced(v.disc, v.y),
    checks.starts_at_or_after(tx.validity_range, t.seal_end),
    checks.ends_before(tx.validity_range, t.refund_at),
    tx.mint == assets.from_asset(p, name, 1),
    emit(tx, 0, p, name, verify_deposit, v),
  }
}

pub fn settle(
  tx: Transaction,
  p: ByteArray,
  magic: Int,
  r: OutputReference,
  s: OutputReference,
) -> Bool {
  let pot = read_pot(at(tx, r), p)
  let (v, name) = read_verify(at(tx, s), p)
  let t = pot.terms
  let node = read_node(ref(tx, p, node_name(t.draw_id)), p)
  expect Some(digest) = node.frozen
  let w = winner_index(v.root, v.y, v.total)
  and {
    checks.script_inputs_are(tx, p, [r, s]),
    pot.status == Open,
    v.phase == Done,
    v.terms == t,
    node.terms == t,
    v.total == node.sold,
    v.root == transcript_root(magic, p, t.draw_id, digest, v.total),
    tx.mint == assets.from_asset(p, name, -1),
    checks.starts_at_or_after(tx.validity_range, t.seal_end),
    checks.ends_before(tx.validity_range, t.refund_at),
    pot_output(
      tx,
      p,
      t.pot_deposit + t.seed,
      Pot { ..pot, status: Settled(w, v.total, v.root, ser_form(v.y)) },
    ),
    pay(tx, 1, v.starter, verify_deposit),
  }
}

/// Anyone retires a Verify state that can no longer settle: from the refund
/// deadline on, or earlier once the pot is no longer Open. The deposit goes
/// back to its starter.
pub fn discard(tx: Transaction, p: ByteArray, s: OutputReference) -> Bool {
  let (v, name) = read_verify(at(tx, s), p)
  let t = v.terms
  let finished =
    if checks.starts_at_or_after(tx.validity_range, t.refund_at) {
      True
    } else {
      let pot = read_pot(ref(tx, p, t.draw_id), p)
      pot.terms == t && pot.status != Open
    }
  and {
    checks.script_inputs_are(tx, p, [s]),
    finished,
    tx.mint == assets.from_asset(p, name, -1),
    pay(tx, 0, v.starter, verify_deposit),
  }
}

/// After settlement anyone moves the exact ticket proceeds into the pot and
/// returns the node reserve to the creator.
pub fn sweep(
  tx: Transaction,
  p: ByteArray,
  r: OutputReference,
  n: OutputReference,
) -> Bool {
  let pot = read_pot(at(tx, r), p)
  let node = read_node(at(tx, n), p)
  let t = pot.terms
  expect Settled { total, .. } = pot.status
  and {
    checks.script_inputs_are(tx, p, [r, n]),
    node.terms == t,
    pot.node_live,
    node.refunded == 0,
    node.sold == total,
    tx.mint == assets.from_asset(p, node_name(t.draw_id), -1),
    pot_output(
      tx,
      p,
      t.pot_deposit + t.seed + total * t.price,
      Pot { ..pot, node_live: False },
    ),
    pay(tx, 1, t.creator, t.node_deposit),
  }
}

/// The current holder of the winning receipt takes seed + proceeds, once.
pub fn claim(
  tx: Transaction,
  p: ByteArray,
  r: OutputReference,
  s: OutputReference,
  name: ByteArray,
) -> Bool {
  let pot = read_pot(at(tx, r), p)
  let t = pot.terms
  expect Settled { winner, total, .. } = pot.status
  let holder = holder_of(tx, p, s, name)
  and {
    checks.script_inputs_are(tx, p, [r]),
    !pot.node_live,
    receipt_index(t.draw_id, name) == Some(winner),
    pot_output(
      tx,
      p,
      t.pot_deposit,
      Pot { ..pot, status: Claimed(holder, total) },
    ),
    pay(tx, 1, holder, t.seed + total * t.price),
  }
}

/// From the refund deadline, on an Open pot, the current holder of a receipt
/// takes its ticket price back from the node.
pub fn refund(
  tx: Transaction,
  p: ByteArray,
  n: OutputReference,
  s: OutputReference,
  name: ByteArray,
) -> Bool {
  let node = read_node(at(tx, n), p)
  let t = node.terms
  let pot = read_pot(ref(tx, p, t.draw_id), p)
  let holder = holder_of(tx, p, s, name)
  expect Some(index) = receipt_index(t.draw_id, name)
  and {
    checks.script_inputs_are(tx, p, [n]),
    index < node.sold,
    pot.terms == t,
    pot.status == Open,
    checks.starts_at_or_after(tx.validity_range, t.refund_at),
    node.refunded < node.sold,
    node_output(tx, p, 0, Node { ..node, refunded: node.refunded + 1 }),
    pay(tx, 1, holder, t.price),
  }
}

/// From the refund deadline, once every ticket is refunded (or none was
/// sold), anyone closes the node; its reserve returns to the creator.
pub fn close(
  tx: Transaction,
  p: ByteArray,
  r: OutputReference,
  n: OutputReference,
) -> Bool {
  let pot = read_pot(at(tx, r), p)
  let node = read_node(at(tx, n), p)
  let t = pot.terms
  and {
    checks.script_inputs_are(tx, p, [r, n]),
    node.terms == t,
    pot.status == Open,
    pot.node_live,
    checks.starts_at_or_after(tx.validity_range, t.refund_at),
    node.refunded == node.sold,
    tx.mint == assets.from_asset(p, node_name(t.draw_id), -1),
    pot_output(tx, p, t.pot_deposit + t.seed, Pot { ..pot, node_live: False }),
    pay(tx, 1, t.creator, t.node_deposit),
  }
}

/// The creator recovers the pot: deposit and seed of a draw that never
/// settled, or the deposit after the prize was claimed.
pub fn reclaim(tx: Transaction, p: ByteArray, r: OutputReference) -> Bool {
  let pot = read_pot(at(tx, r), p)
  let t = pot.terms
  let amount =
    when pot.status is {
      Open -> t.pot_deposit + t.seed
      Claimed { .. } -> t.pot_deposit
      Settled { .. } -> fail @"prize not yet claimed"
    }
  and {
    checks.script_inputs_are(tx, p, [r]),
    !pot.node_live,
    checks.signed_by(tx, t.creator),
    tx.mint == assets.from_asset(p, t.draw_id, -1),
    pay(tx, 0, t.creator, amount),
  }
}

/// After the prize is claimed, a holder may burn a losing receipt.
pub fn burn_losing(
  tx: Transaction,
  p: ByteArray,
  r: OutputReference,
  name: ByteArray,
) -> Bool {
  expect bytearray.length(name) == 32
  let pot = read_pot(ref(tx, p, bytearray.take(name, 24)), p)
  expect Claimed { .. } = pot.status
  expect Some(_) = receipt_index(pot.terms.draw_id, name)
  let owner = holder_of(tx, p, r, name)
  checks.script_inputs_are(tx, p, []) && checks.supported(owner)
}

pub fn mint_handler(
  c: Config,
  action: Action,
  p: ByteArray,
  tx: Transaction,
) -> Bool {
  when action is {
    Create(t, r, f) -> create(tx, p, c, t, r, f)
    Fill(n, o) -> fill(tx, p, n, o)
    Begin(v, r) -> begin(tx, p, c.magic, v, r)
    Settle(r, s) -> settle(tx, p, c.magic, r, s)
    Discard(s) -> discard(tx, p, s)
    Sweep(r, n) -> sweep(tx, p, r, n)
    Claim(r, s, name) -> claim(tx, p, r, s, name)
    Refund(n, s, name) -> refund(tx, p, n, s, name)
    Close(r, n) -> close(tx, p, r, n)
    Reclaim(r) -> reclaim(tx, p, r)
    BurnLosing(r, name) -> burn_losing(tx, p, r, name)
  }
}

pub fn spend_handler(action: SpendAction, r: OutputReference, tx: Transaction) -> Bool {
  let own = at(tx, r)
  expect Script(p) = own.address.payment_credential
  if action == Delegate {
    !list.is_empty(assets.flatten(tx.mint)) && list.has(
      assets.policies(tx.mint),
      p,
    )
  } else {
    expect assets.is_zero(tx.mint) && checks.script_inputs_are(tx, p, [r])
    when action is {
      Contribute(nonce) -> check_contribute(tx, p, own, nonce)
      Merge -> check_merge(tx, p, own)
      Progress(step) -> check_step(tx, p, own, step)
      Cancel -> check_cancel(tx, p, own)
      _ -> False
    }
  }
}
