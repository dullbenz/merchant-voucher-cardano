//// LotBill closed demo: TEST-ADA ONLY. A copy of lotbill2/settle (the devnet
//// replay) for one closed fixture identity: creation only through the
//// one-shot `demo_gate` mint, tickets only from a designated buyer's own key
//// inputs, winner claim only by a designated buyer, a tree of at most one
//// split with reserves sized for it, and the network magic, sale window and
//// deadlines as parameters. Proof, settlement and cleanup stay open to
//// anyone; refunds, deposits and payouts keep their exits. T = 1024 shows
//// verification only; nothing here establishes production fairness.

use aiken/builtin
use aiken/collection/list
use aiken/crypto.{blake2b_224, blake2b_256}
use aiken/math
use aiken/primitive/bytearray
use cardano/address.{Address, Script, VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, NoDatum, Output, OutputReference, Transaction, find_input,
}
use lotbill/checks
use lotbill/encoding.{draw_id_of}
use lotbill2/classgroup.{is_reduced}
use lotbill2/encoding2.{
  Form, acc0, be, fill_acc, node_digest, node_name, parse_receipt, receipt_name,
  ser_form, transcript_root, winner_index,
}
use lotbill2/signed.{Remaining}

/// Exact lovelace a Verify state holds; returned to its starter.
pub const verify_deposit = 12_000_000

/// Deployment parameters, fixed when the validator is applied. `gate` is the
/// demo_gate policy (applied first, so there is no cycle); `magic` is bound
/// into every accumulator and transcript root; `sale` is the longest sale
/// window and the delays the two labelled deadlines (refund fixture, settle
/// fixture), all in ms.
pub type Config {
  gate: ByteArray,
  magic: Int,
  sale: Int,
  refund_delay: Int,
  settle_delay: Int,
}

pub type Terms {
  draw_id: ByteArray,
  creator: Address,
  price: Int,
  close: Int,
  seed: Int,
  pot_deposit: Int,
  node_deposit: Int,
  split_reward: Int,
  iterations: Int,
  delay: Int,
  buyers: List<ByteArray>,
}

/// Open: selling, verifying or refunding. Settled: the winner index is fixed,
/// with the node holding it and its position in that node's own tickets (so
/// Claim needs no node, which Sweep burns); after Sweep the pot also holds the
/// ticket proceeds. Claimed: the winner was paid seed + proceeds.
pub type Status {
  Open
  Settled {
    winner: Int,
    total: Int,
    root: ByteArray,
    y: ByteArray,
    node: Int,
    position: Int,
  }
  Claimed { holder: Address, total: Int }
}

pub type Pot {
  terms: Terms,
  status: Status,
  nodes: Option<Int>,
  closed: Int,
}

pub type Merged {
  left: Int,
  right: Int,
  nodes: Int,
  digest: ByteArray,
}

pub type Node {
  terms: Terms,
  h: Int,
  sold: Int,
  refunded: Int,
  acc: ByteArray,
  split: Bool,
  merged: Option<Merged>,
}

pub type Order {
  terms: Terms,
  holder: Address,
  qty: Int,
  nonce: ByteArray,
}

pub type Phase {
  DiscCheck { counter: Int, rounds: Int }
  EllCheck { counter: Int, rounds: Int }
  Exp { acc: Form, bit: Int, l: Int, r: Int, table: Option<(Form, Form)> }
  Done
}

/// A verification instance. `anchor` is the key-address input its Begin
/// spent and `starter` that input's address; both are fixed for its life.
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

/// Mint redeemer. Every action that spends a script input runs here; the
/// spend handler only delegates (or handles Merge, Progress, Cancel).
pub type Action {
  Create { t: Terms, seed_ref: OutputReference }
  Buy { node_ref: OutputReference, funding_ref: OutputReference, holder: Address, qty: Int }
  Begin { proof: Verify, anchor: OutputReference }
  Settle { pot_ref: OutputReference, verify_ref: OutputReference }
  Discard { verify_ref: OutputReference }
  Sweep { pot_ref: OutputReference, nodes: List<OutputReference> }
  Claim { pot_ref: OutputReference, receipt_ref: OutputReference, name: ByteArray }
  Refund { node_ref: OutputReference, receipt_ref: OutputReference, name: ByteArray }
  Close { pot_ref: OutputReference, node_ref: OutputReference }
  Reclaim { pot_ref: OutputReference }
  Lose { receipt_ref: OutputReference, name: ByteArray }
}

pub type SpendAction {
  Delegate
  Merge
  Progress(Step)
  Cancel
}

// ---------- Token names (roles are told apart by length) ----------
// pot 24 = draw_id, node 26 = draw_id ‖ be2(h), verify 28, receipt 32.

pub const verify_name_length = 28

/// blake2b_224("LOTBILL/v2/verify" ‖ policy ‖ draw_id ‖ anchor tx id ‖ be4(ix)).
/// The anchor is an input spent by Begin, so it existed before Begin's
/// transaction and can be spent only once: the name never depends on the
/// transaction that mints it.
pub fn verify_token(p: ByteArray, draw_id: ByteArray, anchor: OutputReference) {
  "LOTBILL/v2/verify"
    |> bytearray.concat(p)
    |> bytearray.concat(draw_id)
    |> bytearray.concat(anchor.transaction_id)
    |> bytearray.concat(be(anchor.output_index, 4))
    |> blake2b_224
}

// ---------- Candidate primes ----------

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
      node_name(node.terms.draw_id, node.h),
    ) == 1
  node
}

/// A Verify state: its datum, and a value of exactly the deposit plus the
/// one token whose name the datum's own draw and anchor determine.
fn read_verify(o: Output, p: ByteArray) -> (Verify, ByteArray) {
  expect InlineDatum(data) = o.datum
  expect v: Verify = data
  let name = verify_token(p, v.terms.draw_id, v.anchor)
  expect
    o.address == from_script(p) && o.value == tagged(verify_deposit, p, name)
  (v, name)
}

fn node_ref_at(tx: Transaction, p: ByteArray, t: Terms, h: Int) -> Node {
  let node = read_node(ref(tx, p, node_name(t.draw_id, h)), p)
  expect node.terms == t && node.h == h
  node
}

/// Node reserve for a tree of at most one split: an unsplit root holds its
/// own deposit, both children's deposits and the split reward; a split root
/// and nodes 2 and 3 (which never split) hold their deposit only.
pub fn reserve(t: Terms, h: Int, split: Bool) -> Int {
  if h == 1 && !split {
    3 * t.node_deposit + t.split_reward
  } else {
    t.node_deposit
  }
}

fn new_node(tx: Transaction, i: Int, p: ByteArray, t: Terms, h: Int, magic: Int) -> Bool {
  emit(
    tx,
    i,
    p,
    node_name(t.draw_id, h),
    reserve(t, h, False),
    Node(t, h, 0, 0, acc0(magic, p, t.draw_id, h), False, None),
  )
}

/// Exact burn of node tokens 1..count.
fn node_burn(p: ByteArray, draw: ByteArray, h: Int, count: Int) -> assets.Assets {
  if h > count {
    assets.zero
  } else {
    node_burn(p, draw, h + 1, count) |> assets.add(p, node_name(draw, h), -1)
  }
}

// ---------- Spend-side transitions ----------

pub fn check_merge(tx: Transaction, p: ByteArray, own: Output) -> Bool {
  let node = read_node(own, p)
  let t = node.terms
  let (left, right) =
    if node.split {
      let l = node_ref_at(tx, p, t, 2)
      let r = node_ref_at(tx, p, t, 3)
      expect Some(lm) = l.merged
      expect Some(rm) = r.merged
      (Some((lm.digest, l.sold)), Some((rm.digest, r.sold)))
    } else {
      (None, None)
    }
  let digest = node_digest(node.h, node.acc, node.sold, left, right)
  let count =
    fn(c) {
      when c is {
        Some((_, n)) -> n
        None -> 0
      }
    }
  let merged =
    Merged(
      count(left),
      count(right),
      if node.split {
        3
      } else {
        1
      },
      digest,
    )
  let out = Node { ..node, merged: Some(merged) }
  node.merged == None && checks.starts_at_or_after(tx.validity_range, t.close) && checks.output_is(
    tx,
    0,
    own.address,
    own.value,
    InlineDatum(out),
  )
}

pub fn check_step(tx: Transaction, p: ByteArray, own: Output, step: Step) -> Bool {
  let (old, _) = read_verify(own, p)
  let t = old.terms
  let pot = read_pot(ref(tx, p, t.draw_id), p)
  let new_state = Verify { ..old, phase: advance(old, step) }
  and {
    pot.terms == t,
    pot.status == Open,
    checks.starts_at_or_after(tx.validity_range, t.close),
    checks.ends_before(tx.validity_range, t.close + t.delay),
    checks.output_is(
      tx,
      step.output_index,
      own.address,
      own.value,
      InlineDatum(new_state),
    ),
  }
}

// ---------- Mint-side actions ----------

pub fn create(
  tx: Transaction,
  p: ByteArray,
  c: Config,
  t: Terms,
  r: OutputReference,
) -> Bool {
  let draw = t.draw_id
  expect Some(first) = checks.earliest(tx.validity_range)
  and {
    checks.script_inputs_are(tx, p, []),
    t.creator == at(tx, r).address,
    checks.signed_by(tx, t.creator),
    draw == draw_id_of(r),
    t.price == 5_000_000,
    t.pot_deposit == 8_000_000,
    t.seed == 3_000_000,
    t.node_deposit == 3_000_000,
    t.split_reward == 2_000_000,
    t.iterations == 1024,
    t.delay == c.refund_delay || t.delay == c.settle_delay,
    t.close - first <= c.sale,
    checks.ends_before(tx.validity_range, t.close),
    // Exactly the pot, node 1 and the one-shot gate token of this seed.
    tx.mint == (
      assets.from_asset(p, draw, 1)
        |> assets.add(p, node_name(draw, 1), 1)
        |> assets.add(c.gate, draw, 1)
    ),
    emit(tx, 0, p, draw, t.pot_deposit + t.seed, Pot(t, Open, None, 0)),
    new_node(tx, 1, p, t, 1, c.magic),
  }
}

/// A designated buyer buys `qty` tickets on a node. Provenance: every input
/// other than the node sits at that buyer's own key address and the key
/// signs, so the ticket principal (and the fee) can only come from the
/// buyer's key inputs; `funding_ref` is one of them and, being spent, makes
/// the accumulator entry unique.
pub fn buy(
  tx: Transaction,
  p: ByteArray,
  magic: Int,
  n: OutputReference,
  f: OutputReference,
  holder: Address,
  qty: Int,
) -> Bool {
  let node = read_node(at(tx, n), p)
  let t = node.terms
  expect VerificationKey(k) = holder.payment_credential
  let name = receipt_name(t.draw_id, node.h, node.sold, qty)
  let sold = node.sold + qty
  let split = qty == 2 && !node.split
  let updated =
    Node {
      ..node,
      sold: sold,
      acc: fill_acc(node.acc, name, f.transaction_id, f.output_index),
      split: node.split || split,
    }
  let minted = assets.from_asset(p, name, 1)
  and {
    checks.script_inputs_are(tx, p, [n]),
    checks.supported(holder),
    list.has(t.buyers, k),
    list.has(tx.extra_signatories, k),
    // The nominated funding input is a distinct input at the buyer's own key.
    f != n,
    when find_input(tx.inputs, f) is {
      Some(i) -> i.output.address.payment_credential == VerificationKey(k)
      None -> False
    },
    list.all(
      tx.inputs,
      fn(i) {
        i.output_reference == n || i.output.address.payment_credential == VerificationKey(
          k,
        )
      },
    ),
    qty == 1 || qty == 2 && node.h == 1,
    sold <= 10000,
    checks.ends_before(tx.validity_range, t.close),
    emit(
      tx,
      0,
      p,
      node_name(t.draw_id, node.h),
      reserve(t, node.h, updated.split) + sold * t.price,
      updated,
    ),
    checks.output_is(tx, 1, holder, tagged(3_000_000, p, name), NoDatum),
    if split {
      tx.mint == (
        minted
          |> assets.add(p, node_name(t.draw_id, 2), 1)
          |> assets.add(p, node_name(t.draw_id, 3), 1)
      ) && new_node(tx, 2, p, t, 2, magic) && new_node(tx, 3, p, t, 3, magic)
    } else {
      tx.mint == minted
    },
  }
}

pub fn begin(
  tx: Transaction,
  p: ByteArray,
  magic: Int,
  v: Verify,
  r: OutputReference,
) -> Bool {
  let t = v.terms
  let pot = read_pot(ref(tx, p, t.draw_id), p)
  let root = node_ref_at(tx, p, t, 1)
  expect Some(m) = root.merged
  let total = root.sold + m.left + m.right
  let anchor = at(tx, r)
  let name = verify_token(p, t.draw_id, r)
  and {
    checks.script_inputs_are(tx, p, []),
    checks.supported(anchor.address),
    v.anchor == r,
    v.starter == anchor.address,
    pot.terms == t,
    pot.status == Open,
    total > 0,
    v.total == total,
    v.root == transcript_root(magic, p, t.draw_id, m.digest, total),
    v.phase == DiscCheck(0, 0),
    is_reduced(v.disc, v.proof),
    is_reduced(v.disc, v.y),
    checks.starts_at_or_after(tx.validity_range, t.close),
    checks.ends_before(tx.validity_range, t.close + t.delay),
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
  let root = node_ref_at(tx, p, t, 1)
  expect Some(m) = root.merged
  let w = winner_index(v.root, v.y, v.total)
  // Pre-order: root tickets, then node 2's, then node 3's.
  let (h, position) =
    if w < root.sold {
      (1, w)
    } else if w < root.sold + m.left {
      (2, w - root.sold)
    } else {
      (3, w - root.sold - m.left)
    }
  let status = Settled(w, v.total, v.root, ser_form(v.y), h, position)
  and {
    checks.script_inputs_are(tx, p, [r, s]),
    pot.status == Open,
    v.phase == Done,
    v.terms == t,
    v.total == root.sold + m.left + m.right,
    v.root == transcript_root(magic, p, t.draw_id, m.digest, v.total),
    tx.mint == assets.from_asset(p, name, -1),
    checks.starts_at_or_after(tx.validity_range, t.close),
    checks.ends_before(tx.validity_range, t.close + t.delay),
    emit(tx, 0, p, t.draw_id, t.pot_deposit + t.seed, Pot(t, status, Some(m.nodes), 0)),
    pay(tx, 1, v.starter, verify_deposit),
  }
}

/// Anyone may retire a Verify state that can no longer settle: from the
/// refund deadline on (whether or not the pot still exists), or earlier once
/// the authentic pot of the same draw is no longer Open. Its exact deposit
/// goes back to its starter.
pub fn discard(tx: Transaction, p: ByteArray, s: OutputReference) -> Bool {
  let (v, name) = read_verify(at(tx, s), p)
  let t = v.terms
  let finished =
    if checks.starts_at_or_after(tx.validity_range, t.close + t.delay) {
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

/// After settlement: burn exactly nodes 1..count (the count Settle took from
/// the merged root), return their reserves to the creator and move the exact
/// ticket proceeds into the pot, where only the winning receipt can claim them.
pub fn sweep(
  tx: Transaction,
  p: ByteArray,
  r: OutputReference,
  refs: List<OutputReference>,
) -> Bool {
  let pot = read_pot(at(tx, r), p)
  let t = pot.terms
  expect Settled { total, .. } = pot.status
  expect Some(count) = pot.nodes
  expect checks.script_inputs_are(tx, p, [r, ..refs])
  expect list.length(refs) == count && pot.closed == 0
  let (amount, sold) =
    list.foldl(
      refs,
      (0, 0),
      fn(s, agg) {
        let node = read_node(at(tx, s), p)
        expect node.terms == t && node.refunded == 0
        let (bal, tickets) = agg
        (bal + reserve(t, node.h, node.split), tickets + node.sold)
      },
    )
  and {
    sold == total,
    tx.mint == node_burn(p, t.draw_id, 1, count),
    emit(
      tx,
      0,
      p,
      t.draw_id,
      t.pot_deposit + t.seed + total * t.price,
      Pot { ..pot, closed: count },
    ),
    pay(tx, 1, t.creator, amount),
  }
}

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

/// The winning receipt's holder takes seed + ticket proceeds, once, after
/// Sweep. The receipt name was minted by a Fill as (node, start, qty) with
/// start + qty <= that node's sold count, and names are unique.
pub fn claim(
  tx: Transaction,
  p: ByteArray,
  r: OutputReference,
  s: OutputReference,
  name: ByteArray,
) -> Bool {
  let pot = read_pot(at(tx, r), p)
  let t = pot.terms
  expect Settled { total, node, position, .. } = pot.status
  expect Some(count) = pot.nodes
  let holder = holder_of(tx, p, s, name)
  expect Some(ticket) = parse_receipt(name)
  expect VerificationKey(k) = holder.payment_credential
  and {
    checks.script_inputs_are(tx, p, [r]),
    list.has(t.buyers, k),
    pot.closed == count,
    ticket.draw_id == t.draw_id,
    ticket.node == node,
    ticket.start <= position,
    position < ticket.start + ticket.qty,
    emit(
      tx,
      0,
      p,
      t.draw_id,
      t.pot_deposit,
      Pot { ..pot, status: Claimed(holder, total) },
    ),
    pay(tx, 1, holder, t.seed + total * t.price),
  }
}

pub fn refund(
  tx: Transaction,
  p: ByteArray,
  r: OutputReference,
  s: OutputReference,
  name: ByteArray,
) -> Bool {
  let node = read_node(at(tx, r), p)
  let t = node.terms
  let pot = read_pot(ref(tx, p, t.draw_id), p)
  let holder = holder_of(tx, p, s, name)
  expect Some(ticket) = parse_receipt(name)
  let refunded = node.refunded + ticket.qty
  and {
    checks.script_inputs_are(tx, p, [r]),
    ticket.draw_id == t.draw_id,
    ticket.node == node.h,
    pot.terms == t,
    pot.status == Open,
    checks.starts_at_or_after(tx.validity_range, t.close + t.delay),
    refunded <= node.sold,
    emit(
      tx,
      0,
      p,
      node_name(t.draw_id, node.h),
      reserve(t, node.h, node.split) + ( node.sold - refunded ) * t.price,
      Node { ..node, refunded: refunded },
    ),
    pay(tx, 1, holder, t.price * ticket.qty),
  }
}

pub fn close(
  tx: Transaction,
  p: ByteArray,
  r: OutputReference,
  s: OutputReference,
) -> Bool {
  let pot = read_pot(at(tx, r), p)
  let node = read_node(at(tx, s), p)
  let t = pot.terms
  let count =
    if node.h == 1 {
      Some(
        if node.split {
          3
        } else {
          1
        },
      )
    } else {
      pot.nodes
    }
  expect Some(max_count) = count
  and {
    checks.script_inputs_are(tx, p, [r, s]),
    node.terms == t,
    pot.closed < max_count,
    tx.mint == assets.from_asset(p, node_name(t.draw_id, node.h), -1),
    emit(
      tx,
      0,
      p,
      t.draw_id,
      t.pot_deposit + t.seed,
      Pot { ..pot, nodes: count, closed: pot.closed + 1 },
    ),
    pay(tx, 1, t.creator, reserve(t, node.h, node.split)),
    pot.status == Open,
    checks.starts_at_or_after(tx.validity_range, t.close + t.delay),
    node.refunded == node.sold,
  }
}

/// The creator recovers the pot deposit (and the seed of a draw that never
/// settled) once every node is closed. A Settled pot holds the winner's prize
/// and can never be reclaimed.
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
    pot.nodes == Some(pot.closed),
    tx.mint == assets.from_asset(p, t.draw_id, -1),
    pay(tx, 0, t.creator, amount),
  }
}

pub fn lose(tx: Transaction, p: ByteArray, r: OutputReference, name: ByteArray) -> Bool {
  expect Some(ticket) = parse_receipt(name)
  let pot = read_pot(ref(tx, p, ticket.draw_id), p)
  expect Claimed { .. } = pot.status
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
    Create(t, r) -> create(tx, p, c, t, r)
    Buy(n, f, holder, qty) -> buy(tx, p, c.magic, n, f, holder, qty)
    Begin(v, r) -> begin(tx, p, c.magic, v, r)
    Settle(r, s) -> settle(tx, p, c.magic, r, s)
    Discard(s) -> discard(tx, p, s)
    Sweep(r, s) -> sweep(tx, p, r, s)
    Claim(r, s, name) -> claim(tx, p, r, s, name)
    Refund(r, s, name) -> refund(tx, p, r, s, name)
    Close(r, s) -> close(tx, p, r, s)
    Reclaim(r) -> reclaim(tx, p, r)
    Lose(r, name) -> lose(tx, p, r, name)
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
      Merge -> check_merge(tx, p, own)
      Progress(step) -> check_step(tx, p, own, step)
      // Funds sent here by mistake with an owner datum: no token of this
      // policy (so never a pot, node, Verify state or receipt); the owner
      // signs and takes the whole value back. Nothing here can be bought with.
      Cancel -> {
        expect InlineDatum(data) = own.datum
        expect o: Order = data
        checks.signed_by(tx, o.holder) && !list.has(
          assets.policies(own.value),
          p,
        ) && checks.output_is(tx, 0, o.holder, own.value, NoDatum)
      }
      _ -> False
    }
  }
}
