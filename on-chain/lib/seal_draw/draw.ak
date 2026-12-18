//// SealDraw V3 draw validator (spec/sealdraw-v3.md). One script is both the
//// minting policy and the spend script of pots, nodes, orders, receipts and
//// verification states. Creation references the authentic factory and reads
//// unpaused Settings; every other action is open to anyone or to the current
//// holder of the relevant token. The winner comes from a class-group
//// Wesolowski VDF over the draw's frozen transcript, verified on chain in
//// checkpoints with chiavdf 1.2.4's discriminant and challenge derivations
//// (lib/seal_draw/chia), so chiavdf's native prover produces the proofs.
//// That arithmetic runs in the separate verifier (lib/seal_draw/verifier,
//// a withdrawal script named in Config): a verification step here only checks
//// that the verifier ran and that nothing but the phase changed.

use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use aiken/math
use aiken/primitive/bytearray
use cardano/address.{Address, Script, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, NoDatum, Output, OutputReference, Transaction, find_input,
}
use protocol_settings
use seal_draw/checks
use seal_draw/chia
use seal_draw/classgroup.{is_reduced}
use seal_draw/encoding.{
  acc0, child_entry, draw_id_of, fill_acc, no_child, node_digest, node_name,
  receipt_index, receipt_name, seal_acc, transcript_root, verify_name,
  winner_index,
}
use seal_draw/form.{Form, be}
use seal_draw/signed.{Remaining}

// ---------- Fixed amounts and creator bounds ----------

pub const preset = 3

/// ADA sent with each receipt to its holder (covers the receipt's min-UTxO).
pub const receipt_ada = 3_000_000

/// The creator's contribution to the prize.
pub const seed = 3_000_000

pub const pot_deposit = 8_000_000

pub const node_deposit = 3_000_000

/// Per verification instance, returned to its starter.
pub const verify_deposit = 12_000_000

/// Paid by a splitting fill to the address its submitter names.
pub const split_reward = 1_000_000

/// What a split takes from the price of the ticket whose fill makes it: the
/// two children's deposits and the split reward.
pub const split_cost = 7_000_000

/// The smallest ADA-only payment the contract makes.
pub const min_payout = 1_000_000

/// Nodes 1..1023: a node below 512 may split into 2h and 2h + 1.
pub const max_node = 1023

/// Ticket price bounds (lovelace); Settings may raise the minimum. Every
/// ticket can fund a split.
pub const min_price = 7_000_000

pub const max_price = 100_000_000_000

/// Sale length bounds (ms): 10 minutes to 30 days; Settings may narrow them.
pub const min_sale_ms = 600_000

pub const max_sale_ms = 2_592_000_000

/// Receipt names store the zero-based ticket index in 3 bytes, so a draw can
/// issue at most 2^24 tickets. Node lovelace stays below
/// node_deposit + 2^24 × max_price < 2^64.
pub const max_tickets = 16_777_216

/// Name of the factory's unique token (under the factory policy).
pub const factory_token = "SEALDRAW/v3/factory"

// ---------- Datums and redeemers ----------

/// Applied parameters: the factory script hash (its NFT policy and address),
/// the Settings NFT, the network magic bound into every transcript, the
/// release's timing and the verifier's script hash (a registered withdrawal
/// script, validators/seal_draw_verifier).
pub type Config {
  factory: ByteArray,
  settings_policy: ByteArray,
  settings_name: ByteArray,
  magic: Int,
  timing: Timing,
  verifier: ByteArray,
}

/// The release's timing (spec/sealdraw-v3.md section 4). `seal_ms` is the
/// longest head start W an attacker may have: a sale longer than W gets a
/// seal window of W after close, a shorter sale none. `rate` is the assumed
/// attacker speed in squarings per second, twice the fastest known hardware.
/// A draw's T is min(sale, W) × rate, so even that attacker needs longer than
/// its head start. `settle_ms` follows the seal window: settlement only
/// before it ends, refunds only after. Production: 10 min, 7 days, 2,600,000.
pub type Timing {
  seal_ms: Int,
  settle_ms: Int,
  rate: Int,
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

/// The factory datum: which draw policy it admits. The factory token is
/// minted once and never spent; Create only references it.
pub type Factory {
  draw_policy: ByteArray,
  preset: Int,
}

pub type Status {
  Open
  Settled { winner: Int, total: Int, root: ByteArray, y: ByteArray }
  Claimed { holder: Address, total: Int }
}

/// `nodes`: how many nodes the tree has, recorded from the frozen node 1 (at
/// Settle, or by Count); `closed`: how many have been swept or closed.
pub type Pot {
  terms: Terms,
  status: Status,
  nodes: Option<Int>,
  closed: Int,
}

/// A frozen node: its digest, the ticket totals of its two child subtrees and
/// the number of nodes in its subtree (itself included).
pub type Frozen {
  digest: ByteArray,
  left: Int,
  right: Int,
  nodes: Int,
}

/// Node `h` of the draw's tree. `held`: ticket money it holds. `funder`: who
/// paid this node's deposit through a split (None for node 1, the creator's).
/// `split`: the index of the ticket that paid this node's split, if it split.
pub type Node {
  terms: Terms,
  h: Int,
  sold: Int,
  refunded: Int,
  held: Int,
  acc: ByteArray,
  contributions: Int,
  funder: Option<Address>,
  split: Option<Int>,
  frozen: Option<Frozen>,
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
  /// First step: y_ser is chiavdf's encoding of y.
  Encode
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
  y_ser: ByteArray,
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
  Fill {
    node_ref: OutputReference,
    order_ref: OutputReference,
    split: Option<Address>,
  }
  Begin { proof: Verify, anchor: OutputReference }
  Settle { pot_ref: OutputReference, verify_ref: OutputReference }
  Discard { verify_ref: OutputReference }
  Sweep { pot_ref: OutputReference, node_refs: List<OutputReference> }
  Claim {
    pot_ref: OutputReference,
    receipt_ref: OutputReference,
    name: ByteArray,
  }
  Refund {
    node_ref: OutputReference,
    receipt_ref: OutputReference,
    name: ByteArray,
  }
  Close { pot_ref: OutputReference, node_refs: List<OutputReference> }
  Reclaim { pot_ref: OutputReference }
  BurnLosing { receipt_ref: OutputReference, name: ByteArray }
}

/// Spend redeemer. Delegate: the mint handler checks the whole transaction.
pub type SpendAction {
  Delegate
  Contribute { nonce: ByteArray }
  Merge { output_index: Int }
  Progress(Step)
  Cancel
  Count
}

// ---------- Candidate primes ----------
//
// Candidates follow chiavdf's HashPrime (lib/seal_draw/chia): the discriminant
// from the transcript root (1024 bits, bits 0, 1, 2 and 1023 set) and the
// challenge prime from BQFC(generator) ‖ BQFC(y) (264 bits, bits 0 and 263
// set). Skipped candidates are proven composite by hints; the accepted one
// passes hash-derived Miller–Rabin rounds (`selected`).

/// Masked HashPrime candidate `i` of the discriminant (wide) or the
/// challenge prime.
fn candidate(state: Verify, wide: Bool, i: Int) -> Int {
  if wide {
    let h = chia.hash_prime_raw(state.root, 32, 4, 1024, i)
    let top = math.pow2(1023)
    h % top - h % 8 + top + 7
  } else {
    let seed = bytearray.concat(chia.generator_bqfc, state.y_ser)
    let h = chia.hash_prime_raw(seed, 200, 2, 264, i)
    let top = math.pow2(263)
    h % top - h % 2 + top + 1
  }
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

fn earlier(state: Verify, wide: Bool, i: Int, hints: List<Int>) -> Int {
  when hints is {
    [] -> i
    [h, ..rest] -> {
      let n = candidate(state, wide, i)
      expect
        if h > 0 {
          h > 1 && h < n && n % h == 0
        } else {
          let (odd, s) = odd_part(n - 1, 0)
          -h >= 2 && -h <= n - 2 && !mr(n, -h, odd, s)
        }
      earlier(state, wide, i + 1, rest)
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
    // Base k: a full-width SHA-256 expansion of stem ‖ be4(k), as HashPrime
    // expands its seed, reduced into [2, n − 2].
    let seed = bytearray.concat(stem, be(k, 4))
    let h = if wide {
      chia.hash_prime_raw(seed, bytearray.length(seed), 4, 1024, 0)
    } else {
      chia.hash_prime_raw(seed, bytearray.length(seed), 2, 264, 0)
    }
    let base = 2 + h % ( n - 3 )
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
  let i = earlier(state, wide, counter, hints)
  let end = done + step.n
  expect and {
      step.n >= 0,
      end <= 32,
      i > counter || step.n > 0,
      done == 0 || i == counter,
    }
  expect
    if step.n > 0 {
      let n = if wide {
        -state.disc
      } else {
        state.ell
      }
      let (odd, s) = odd_part(n - 1, 0)
      let width = if wide {
        128
      } else {
        33
      }
      let stem = bytearray.concat("SEALDRAW/v3/mr", be(n, width))
      candidate(state, wide, i) == n && selected(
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
    Encode -> {
      expect state.y_ser == chia.bqfc(state.y)
      DiscCheck(0, 0)
    }
    DiscCheck(i, k) -> check_primes(state, step, True, i, k)
    EllCheck(i, k) -> check_primes(state, step, False, i, k)
    Exp(acc, bit, l, t, table) -> {
      let r = builtin.exp_mod_integer(2, state.terms.iterations, state.ell)
      let (next, bases) = signed.signed_step(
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
  expect Some(i) = list.find(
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
  expect and {
      o.address == from_script(p),
      node.h >= 1,
      node.h <= max_node,
      assets.quantity_of(o.value, p, node_name(node.terms.draw_id, node.h)) == 1,
    }
  node
}

/// Node `h` of the draw, read from the reference inputs.
fn ref_node(tx: Transaction, p: ByteArray, t: Terms, h: Int) -> Node {
  let node = read_node(ref(tx, p, node_name(t.draw_id, h)), p)
  expect node.terms == t && node.h == h
  node
}

/// Frozen node 1 of the draw (reference input): its record and ticket total.
fn frozen_root(tx: Transaction, p: ByteArray, t: Terms) -> (Frozen, Int) {
  let root = ref_node(tx, p, t, 1)
  expect Some(f) = root.frozen
  (f, root.sold + f.left + f.right)
}

/// Pre-order offset of node h's first ticket: a node's own tickets, then its
/// left subtree, then its right one. Reads every ancestor, frozen.
fn offset(tx: Transaction, p: ByteArray, t: Terms, h: Int) -> Int {
  if h == 1 {
    0
  } else {
    let parent = ref_node(tx, p, t, h / 2)
    expect Some(f) = parent.frozen
    let right_turn = if h % 2 == 1 {
      f.left
    } else {
      0
    }
    offset(tx, p, t, h / 2) + parent.sold + right_turn
  }
}

fn read_verify(o: Output, p: ByteArray) -> (Verify, ByteArray) {
  expect InlineDatum(data) = o.datum
  expect v: Verify = data
  let name = verify_name(p, v.terms.draw_id, v.anchor)
  expect
    o.address == from_script(p) && o.value == tagged(verify_deposit, p, name)
  (v, name)
}

/// Lovelace a node holds: its deposit plus the ticket money it holds.
fn node_value(node: Node) -> Int {
  node.terms.node_deposit + node.held
}

fn pot_output(tx: Transaction, p: ByteArray, amount: Int, pot: Pot) -> Bool {
  emit(tx, 0, p, pot.terms.draw_id, amount, pot)
}

fn node_output(tx: Transaction, p: ByteArray, i: Int, node: Node) -> Bool {
  emit(tx, i, p, node_name(node.terms.draw_id, node.h), node_value(node), node)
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

/// The terms of a draw: the creator's price, close and ticket cap, the fixed
/// amounts, and the seal window, settlement window and T that follow from the
/// sale length `close - opens` and this release's timing.
pub fn terms_for(
  draw_id: ByteArray,
  creator: Address,
  price: Int,
  opens: Int,
  close: Int,
  max_issued: Int,
  timing: Timing,
) -> Terms {
  let sale = close - opens
  let seal_end = if sale > timing.seal_ms {
    close + timing.seal_ms
  } else {
    close
  }
  Terms {
    draw_id,
    creator,
    preset,
    price,
    receipt_ada,
    seed,
    pot_deposit,
    node_deposit,
    iterations: math.min(sale, timing.seal_ms) * timing.rate / 1000,
    max_issued,
    close,
    seal_end,
    refund_at: seal_end + timing.settle_ms,
  }
}

fn reference(tx: Transaction, r: OutputReference) -> Output {
  expect Some(input) = list.find(
    tx.reference_inputs,
    fn(i) { i.output_reference == r },
  )
  input.output
}

/// Anyone with a supported key address creates a draw from a fresh input it
/// controls, referencing (not spending) the authentic factory. The creator
/// chooses the ticket price, the close and the ticket cap within the hard
/// bounds above, narrowed by Settings; everything else is fixed.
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
  expect Some(last) = checks.latest(tx.validity_range)
  let factory = reference(tx, f)
  expect InlineDatum(fd) = factory.datum
  expect state: Factory = fd
  expect Some(seed_input) = find_input(tx.inputs, r)
  let params = protocol_settings.read(tx, c.settings_policy, c.settings_name)
  let shortest = math.max(min_sale_ms, params.min_sale_ms)
  let longest = math.min(max_sale_ms, params.max_sale_ms)
  and {
    checks.script_inputs_are(tx, p, []),
    factory.address == from_script(c.factory),
    assets.quantity_of(factory.value, c.factory, factory_token) == 1,
    state.draw_policy == p,
    state.preset == preset,
    !params.pause_new_draws,
    t.price >= math.max(min_price, params.min_ticket_price),
    t.price <= max_price,
    t.max_issued >= 1,
    t.max_issued <= max_tickets,
    t.close % 1000 == 0,
    // The sale lasts at least `shortest` from the latest moment the
    // transaction can land, and at most `longest` from the earliest.
    t.close - last >= shortest,
    t.close - first <= longest,
    checks.supported(t.creator),
    t.creator == seed_input.output.address,
    checks.signed_by(tx, t.creator),
    draw == draw_id_of(r),
    // The sale is measured from the earliest moment the transaction can
    // land, so it is never shorter than the time tickets can really be sold.
    t == terms_for(
      draw,
      t.creator,
      t.price,
      first,
      t.close,
      t.max_issued,
      c.timing,
    ),
    tx.mint == (
      assets.from_asset(p, draw, 1) |> assets.add(p, node_name(draw, 1), 1)
    ),
    pot_output(tx, p, pot_deposit + seed, Pot(t, Open, None, 0)),
    node_output(tx, p, 1, new_node(c.magic, p, t, 1, None)),
  }
}

/// Factory mint: exactly one token, only in the transaction that spends
/// `boot`, into one output at the factory address holding ADA and that token,
/// with a datum naming the draw policy it admits.
pub fn bootstrap(boot: OutputReference, f: ByteArray, tx: Transaction) -> Bool {
  expect [out] = list.filter(
    tx.outputs,
    fn(o) { o.address.payment_credential == Script(f) },
  )
  expect InlineDatum(data) = out.datum
  expect state: Factory = data
  and {
    find_input(tx.inputs, boot) != None,
    tx.mint == assets.from_asset(f, factory_token, 1),
    out.address == from_script(f),
    assets.without_lovelace(out.value) == assets.from_asset(f, factory_token, 1),
    out.reference_script == None,
    state.preset == preset,
    bytearray.length(state.draw_policy) == 28,
  }
}

/// A new, empty node `h`. `funder`: who paid its deposit (None: the creator).
fn new_node(
  magic: Int,
  p: ByteArray,
  t: Terms,
  h: Int,
  funder: Option<Address>,
) -> Node {
  Node {
    terms: t,
    h,
    sold: 0,
    refunded: 0,
    held: 0,
    acc: acc0(magic, p, t.draw_id, h),
    contributions: 0,
    funder,
    split: None,
    frozen: None,
  }
}

// ---------- Sale ----------

/// Anyone fills a valid order before close: node h issues its next ticket to
/// the order's holder, with the receipt ADA, and commits the order's out-ref.
/// The order's whole value is used, so nothing is left behind.
///
/// With `split = Some(rewardee)` the same fill splits an unsplit node below
/// 512 of an uncapped draw: it mints nodes 2h and 2h + 1 (outputs 2 and 3,
/// each holding the node deposit, funded by this ticket's holder) and pays the
/// split reward to `rewardee` (output 4). The split cost comes out of this
/// ticket's price, so the node keeps price − split_cost of it.
pub fn fill(
  tx: Transaction,
  p: ByteArray,
  magic: Int,
  n: OutputReference,
  o: OutputReference,
  split: Option<Address>,
) -> Bool {
  let node = read_node(at(tx, n), p)
  let t = node.terms
  let order_out = at(tx, o)
  expect InlineDatum(od) = order_out.datum
  expect order: Order = od
  let name = receipt_name(t.draw_id, node.h, node.sold)
  let updated = Node {
    ..node,
    sold: node.sold + 1,
    acc: fill_acc(node.acc, name, o),
  }
  let common = and {
    checks.script_inputs_are(tx, p, [n, o]),
    order_out.address == from_script(p),
    order_out.value == assets.from_lovelace(t.price + t.receipt_ada),
    order.draw_id == t.draw_id,
    checks.supported(order.owner),
    checks.supported(order.holder),
    node.frozen == None,
    node.sold < t.max_issued,
    checks.ends_before(tx.validity_range, t.close),
    checks.output_is(
      tx,
      1,
      order.holder,
      tagged(t.receipt_ada, p, name),
      NoDatum,
    ),
  }
  when split is {
    None -> and {
        common,
        tx.mint == assets.from_asset(p, name, 1),
        node_output(tx, p, 0, Node { ..updated, held: node.held + t.price }),
      }
    Some(rewardee) -> {
      let l = 2 * node.h
      and {
        common,
        node.split == None,
        l < max_node,
        t.max_issued == max_tickets,
        // What the ticket's refund will be, price − split_cost, is either
        // nothing or a payable amount.
        t.price == split_cost || t.price >= split_cost + min_payout,
        tx.mint == (
          assets.from_asset(p, name, 1)
            |> assets.add(p, node_name(t.draw_id, l), 1)
            |> assets.add(p, node_name(t.draw_id, l + 1), 1)
        ),
        node_output(
          tx,
          p,
          0,
          Node {
            ..updated,
            held: node.held + t.price - split_cost,
            split: Some(node.sold),
          },
        ),
        node_output(tx, p, 2, new_node(magic, p, t, l, Some(order.holder))),
        node_output(tx, p, 3, new_node(magic, p, t, l + 1, Some(order.holder))),
        pay(tx, 4, rewardee, split_reward),
      }
    }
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
  let out = Node {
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

/// Anyone freezes node h from seal_end on, once its children (if it split)
/// are frozen, reading them as reference inputs. Several nodes may be merged
/// in one transaction, each into its own output.
pub fn check_merge(
  tx: Transaction,
  p: ByteArray,
  own: Output,
  output_index: Int,
) -> Bool {
  let node = read_node(own, p)
  let t = node.terms
  expect None = node.frozen
  let (l_entry, r_entry, left, right, nodes) = when node.split is {
    None -> (no_child, no_child, 0, 0, 1)
    Some(_) -> {
      let a = ref_node(tx, p, t, 2 * node.h)
      let b = ref_node(tx, p, t, 2 * node.h + 1)
      expect Some(fa) = a.frozen
      expect Some(fb) = b.frozen
      let ta = a.sold + fa.left + fa.right
      let tb = b.sold + fb.left + fb.right
      (
        child_entry(fa.digest, ta),
        child_entry(fb.digest, tb),
        ta,
        tb,
        1 + fa.nodes + fb.nodes,
      )
    }
  }
  let digest = node_digest(
    node.h,
    node.acc,
    node.sold,
    node.contributions,
    l_entry,
    r_entry,
  )
  let out = Node { ..node, frozen: Some(Frozen { digest, left, right, nodes }) }
  and {
    checks.starts_at_or_after(tx.validity_range, t.seal_end),
    checks.output_is(tx, output_index, own.address, own.value, InlineDatum(out)),
  }
}

/// Anyone records the tree's node count in the pot from the frozen node 1,
/// so the refund path can finish.
pub fn check_count(tx: Transaction, p: ByteArray, own: Output) -> Bool {
  let pot = read_pot(own, p)
  expect None = pot.nodes
  let (f, _) = frozen_root(tx, p, pot.terms)
  checks.output_is(
    tx,
    0,
    own.address,
    own.value,
    InlineDatum(Pot { ..pot, nodes: Some(f.nodes) }),
  )
}

/// One verification step. The verifier (a withdrawal script) checks the new
/// phase; here only that it ran, that the window is open, and that the state
/// keeps its address, value and every field except the phase.
pub fn check_step(
  tx: Transaction,
  p: ByteArray,
  verifier: ByteArray,
  own: Output,
  step: Step,
) -> Bool {
  let (old, _) = read_verify(own, p)
  let t = old.terms
  let pot = read_pot(ref(tx, p, t.draw_id), p)
  expect Some(out) = list.at(tx.outputs, step.output_index)
  expect InlineDatum(data) = out.datum
  expect new: Verify = data
  and {
    pairs.has_key(tx.withdrawals, Script(verifier)),
    pot.terms == t,
    pot.status == Open,
    checks.starts_at_or_after(tx.validity_range, t.seal_end),
    checks.ends_before(tx.validity_range, t.refund_at),
    new == Verify { ..old, phase: new.phase },
    checks.output_is(
      tx,
      step.output_index,
      own.address,
      own.value,
      InlineDatum(new),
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
  let (f, total) = frozen_root(tx, p, t)
  let anchor = at(tx, r)
  let name = verify_name(p, t.draw_id, r)
  and {
    checks.script_inputs_are(tx, p, []),
    checks.supported(anchor.address),
    v.anchor == r,
    v.starter == anchor.address,
    pot.terms == t,
    pot.status == Open,
    total > 0,
    v.total == total,
    v.root == transcript_root(magic, p, t.draw_id, f.digest, total),
    v.phase == Encode,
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
  let (f, total) = frozen_root(tx, p, t)
  let w = winner_index(v.root, v.y_ser, v.total)
  and {
    checks.script_inputs_are(tx, p, [r, s]),
    pot.status == Open,
    v.phase == Done,
    v.terms == t,
    v.total == total,
    v.root == transcript_root(magic, p, t.draw_id, f.digest, total),
    tx.mint == assets.from_asset(p, name, -1),
    checks.starts_at_or_after(tx.validity_range, t.seal_end),
    checks.ends_before(tx.validity_range, t.refund_at),
    pot_output(
      tx,
      p,
      t.pot_deposit + t.seed,
      Pot {
        ..pot,
        status: Settled(w, v.total, v.root, v.y_ser),
        nodes: Some(f.nodes),
      },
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
  let finished = if checks.starts_at_or_after(tx.validity_range, t.refund_at) {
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

/// Read `refs` as nodes of the draw with terms `t`, each burned in this
/// transaction: (nodes in order, the burn).
fn burned(
  tx: Transaction,
  p: ByteArray,
  t: Terms,
  refs: List<OutputReference>,
) -> (List<Node>, assets.Assets) {
  list.foldr(
    refs,
    ([], assets.zero),
    fn(r, (nodes, burn)) {
      let node = read_node(at(tx, r), p)
      expect node.terms == t
      ([node, ..nodes], assets.add(burn, p, node_name(t.draw_id, node.h), -1))
    },
  )
}

/// Payouts in output order from index `i`: one exact ADA output each, none
/// for a zero amount.
fn pays(tx: Transaction, i: Int, payouts: List<(Address, Int)>) -> Bool {
  when payouts is {
    [] -> True
    [(to, amount), ..rest] ->
      if amount == 0 {
        pays(tx, i, rest)
      } else {
        pay(tx, i, to, amount) && pays(tx, i + 1, rest)
      }
  }
}

/// After the prize is claimed, anyone sweeps nodes, several at a time: their
/// ticket money and every child's deposit (paid from ticket money) go to the
/// winner; node 1's deposit returns to the creator. Each node is burned.
pub fn sweep(
  tx: Transaction,
  p: ByteArray,
  r: OutputReference,
  refs: List<OutputReference>,
) -> Bool {
  let pot = read_pot(at(tx, r), p)
  let t = pot.terms
  expect Claimed { holder, .. } = pot.status
  let (nodes, burn) = burned(tx, p, t, refs)
  let to_winner = list.foldr(
    nodes,
    0,
    fn(n, acc) {
      let deposit = if n.funder == None {
        0
      } else {
        t.node_deposit
      }
      acc + n.held + deposit
    },
  )
  let to_creator = if list.any(nodes, fn(n) { n.funder == None }) {
    t.node_deposit
  } else {
    0
  }
  and {
    refs != [],
    checks.script_inputs_are(tx, p, [r, ..refs]),
    list.all(nodes, fn(n) { n.refunded == 0 }),
    tx.mint == burn,
    pot_output(
      tx,
      p,
      t.pot_deposit,
      Pot { ..pot, closed: pot.closed + list.length(nodes) },
    ),
    pays(tx, 1, [(holder, to_winner), (t.creator, to_creator)]),
  }
}

/// The current holder of the winning receipt takes the seed, once. The
/// receipt's place in the ticket order is proven from the frozen ancestors of
/// its node, read as reference inputs; the nodes' ticket money follows by Sweep.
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
  expect Some((h, i)) = receipt_index(t.draw_id, name)
  let node = ref_node(tx, p, t, h)
  and {
    checks.script_inputs_are(tx, p, [r]),
    i < node.sold,
    offset(tx, p, t, h) + i == winner,
    pot_output(
      tx,
      p,
      t.pot_deposit,
      Pot { ..pot, status: Claimed(holder, total) },
    ),
    pay(tx, 1, holder, t.seed),
  }
}

/// From the refund deadline, on an Open pot, the current holder of a receipt
/// of node h takes its ticket price back from that node, less the split cost
/// for the ticket that paid the node's split (whose deposits return later).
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
  expect Some((h, i)) = receipt_index(t.draw_id, name)
  let amount = if node.split == Some(i) {
    t.price - split_cost
  } else {
    t.price
  }
  and {
    checks.script_inputs_are(tx, p, [n]),
    h == node.h,
    i < node.sold,
    pot.terms == t,
    pot.status == Open,
    checks.starts_at_or_after(tx.validity_range, t.refund_at),
    node.refunded < node.sold,
    node_output(
      tx,
      p,
      0,
      Node { ..node, refunded: node.refunded + 1, held: node.held - amount },
    ),
    pays(tx, 1, [(holder, amount)]),
  }
}

/// From the refund deadline, once the tree's node count is recorded, anyone
/// closes frozen, fully refunded nodes, several at a time: each deposit
/// returns to whoever paid it (the creator for node 1).
pub fn close(
  tx: Transaction,
  p: ByteArray,
  r: OutputReference,
  refs: List<OutputReference>,
) -> Bool {
  let pot = read_pot(at(tx, r), p)
  let t = pot.terms
  let (nodes, burn) = burned(tx, p, t, refs)
  and {
    refs != [],
    checks.script_inputs_are(tx, p, [r, ..refs]),
    pot.status == Open,
    pot.nodes != None,
    checks.starts_at_or_after(tx.validity_range, t.refund_at),
    list.all(
      nodes,
      fn(n) { n.frozen != None && n.refunded == n.sold && n.held == 0 },
    ),
    tx.mint == burn,
    pot_output(
      tx,
      p,
      t.pot_deposit + t.seed,
      Pot { ..pot, closed: pot.closed + list.length(nodes) },
    ),
    pays(
      tx,
      1,
      list.map(
        nodes,
        fn(n) {
          when n.funder is {
            Some(a) -> (a, t.node_deposit)
            None -> (t.creator, t.node_deposit)
          }
        },
      ),
    ),
  }
}

/// The creator recovers the pot once every node is swept or closed: deposit
/// and seed of a draw that never settled, or the deposit after the claim.
pub fn reclaim(tx: Transaction, p: ByteArray, r: OutputReference) -> Bool {
  let pot = read_pot(at(tx, r), p)
  let t = pot.terms
  let amount = when pot.status is {
    Open -> t.pot_deposit + t.seed
    Claimed { .. } -> t.pot_deposit
    Settled { .. } -> fail @"prize not yet claimed"
  }
  and {
    checks.script_inputs_are(tx, p, [r]),
    pot.nodes == Some(pot.closed),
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
    Fill(n, o, split) -> fill(tx, p, c.magic, n, o, split)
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

pub fn spend_handler(
  c: Config,
  action: SpendAction,
  r: OutputReference,
  tx: Transaction,
) -> Bool {
  let own = at(tx, r)
  expect Script(p) = own.address.payment_credential
  when action is {
    Delegate ->
      !list.is_empty(assets.flatten(tx.mint)) && list.has(
        assets.policies(tx.mint),
        p,
      )
    // Merges may share a transaction. Every other spend of this policy there
    // fails (it needs a mint or a lone script input), so each spent script
    // input is a node checking its own output.
    Merge { output_index } ->
      assets.is_zero(tx.mint) && check_merge(tx, p, own, output_index)
    _ -> {
      expect assets.is_zero(tx.mint) && checks.script_inputs_are(tx, p, [r])
      when action is {
        Contribute(nonce) -> check_contribute(tx, p, own, nonce)
        Progress(step) -> check_step(tx, p, c.verifier, own, step)
        Cancel -> check_cancel(tx, p, own)
        Count -> check_count(tx, p, own)
        _ -> False
      }
    }
  }
}
