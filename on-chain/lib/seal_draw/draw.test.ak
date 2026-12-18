//// Handler tests for SealDraw V3 (lib/seal_draw/draw.ak). Each negative
//// case changes one thing in a passing transaction. The VDF arithmetic is
//// covered by seal_draw/classgroup.test, seal_draw/chia.test and the devnet
//// replays; here Verify states use a toy form and the Done phase where
//// settlement is tested. The test release has W = 1,024 s and 1 squaring/s,
//// so the default draw (a 20-minute sale) has T = 1024 (Config.timing).

use aiken/collection/list
use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Spend, Transaction,
  placeholder,
}
use contracts_library/settings/types.{SettingsDatum}
use protocol_settings.{Params, ProtocolSettings}
use seal_draw/chia.{bqfc}
use seal_draw/draw.{
  Begin, BurnLosing, Cancel, Claim, Claimed, Close, Config, Contribute, Count,
  Create, Delegate, DiscCheck, Discard, Done, EllCheck, Encode, Factory, Fill,
  Frozen, Merge, Node, Open, Order, Pot, Progress, Reclaim, Refund, Settle,
  Settled, Step, Sweep, Terms, Timing, Verify, bootstrap, factory_token,
  max_price, max_tickets, mint_handler, preset, spend_handler, split_cost,
  split_reward, terms_for, verify_deposit,
}
use seal_draw/encoding.{
  acc0, child_entry, draw_id_of, fill_acc, no_child, node_digest, node_name,
  receipt_name, seal_acc, transcript_root, verify_name, winner_index,
}
use seal_draw/fixtures.{from, key_address, range, ref}
use seal_draw/form.{Form}
use seal_draw/verifier

const p = #"abababababababababababababababababababababababababababab"

const fac = #"fafafafafafafafafafafafafafafafafafafafafafafafafafafafa"

const settings_policy =
  #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

const settings_name = #"73657474696e6773"

const magic = 1

const verifier_hash =
  #"7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e"

const first = 1_800_000_000_000

const creator_key = #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"

const owner_key = #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

const holder_key = #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

const starter_key =
  #"5151515151515151515151515151515151515151515151515151515151"

const other_key = #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

fn timing() -> Timing {
  // W = 1,024 s at 1 squaring/s gives T = 1024 for sales longer than W.
  Timing { seal_ms: 1_024_000, settle_ms: 21_600_000, rate: 1 }
}

fn cfg() -> Config {
  Config {
    factory: fac,
    settings_policy,
    settings_name,
    magic,
    timing: timing(),
    verifier: verifier_hash,
  }
}

fn script() -> Address {
  Address { payment_credential: Script(p), stake_credential: None }
}

fn seed_ref() -> OutputReference {
  ref(1, 0)
}

fn draw() -> ByteArray {
  draw_id_of(seed_ref())
}

fn terms() -> Terms {
  terms_with(10_000_000, first + 1_200_000, 8)
}

/// A creator's choice of price, close and cap.
fn terms_with(price: Int, close: Int, cap: Int) -> Terms {
  terms_for(
    draw(),
    key_address(creator_key),
    price,
    first,
    close,
    cap,
    timing(),
  )
}

fn close() -> Int {
  terms().close
}

fn seal_end() -> Int {
  terms().seal_end
}

fn refund_at() -> Int {
  terms().refund_at
}

fn input(r: OutputReference, o: Output) -> Input {
  Input { output_reference: r, output: o }
}

fn pay(to: Address, lovelace: Int) -> Output {
  Output {
    address: to,
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn at_script(lovelace: Int, name: ByteArray, datum: Data) -> Output {
  Output {
    address: script(),
    value: assets.from_lovelace(lovelace) |> assets.add(p, name, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn fee() -> Input {
  input(ref(5, 0), pay(key_address(other_key), 50_000_000))
}

fn ok(action, tx: Transaction) -> Bool {
  mint_handler(cfg(), action, p, tx)
}

fn spend_ok(action, r: OutputReference, tx: Transaction) -> Bool {
  spend_handler(cfg(), action, r, tx)
}

// ---------- Settings and factory ----------

fn params(paused: Bool) -> Params {
  Params {
    pause_new_draws: paused,
    min_sale_ms: 60_000,
    max_sale_ms: 2_592_000_000,
    min_ticket_price: 8_000_000,
  }
}

fn settings_ref(paused: Bool) -> Input {
  settings_with(params(paused))
}

fn settings_with(ps: Params) -> Input {
  input(
    ref(8, 0),
    Output {
      address: Address {
        payment_credential: Script(settings_policy),
        stake_credential: None,
      },
      value: assets.from_lovelace(5_000_000)
        |> assets.add(settings_policy, settings_name, 1),
      datum: InlineDatum(
        SettingsDatum {
          current: ProtocolSettings { params: ps },
          next: None,
          next_apply: None,
        },
      ),
      reference_script: None,
    },
  )
}

fn factory_at(hash: ByteArray, datum: Data) -> Output {
  Output {
    address: Address {
      payment_credential: Script(hash),
      stake_credential: None,
    },
    value: assets.from_lovelace(2_000_000) |> assets.add(hash, factory_token, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn factory_out() -> Output {
  factory_at(fac, Factory { draw_policy: p, preset })
}

fn factory_ref() -> OutputReference {
  ref(7, 0)
}

// ---------- Factory bootstrap ----------

fn boot_ref() -> OutputReference {
  ref(6, 0)
}

fn boot_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(boot_ref(), pay(key_address(other_key), 10_000_000))],
    outputs: [factory_out(), pay(key_address(other_key), 7_000_000)],
    mint: assets.from_asset(fac, factory_token, 1),
    validity_range: range(first, first + 180_000),
  }
}

test factory_bootstrap_ok() {
  bootstrap(boot_ref(), fac, boot_tx())
}

test factory_bootstrap_without_its_input() fail {
  bootstrap(boot_ref(), fac, Transaction { ..boot_tx(), inputs: [fee()] })
}

test factory_bootstrap_two_tokens() fail {
  bootstrap(
    boot_ref(),
    fac,
    Transaction { ..boot_tx(), mint: assets.from_asset(fac, factory_token, 2) },
  )
}

test factory_bootstrap_other_preset() fail {
  bootstrap(
    boot_ref(),
    fac,
    Transaction {
      ..boot_tx(),
      outputs: [factory_at(fac, Factory { draw_policy: p, preset: 2 })],
    },
  )
}

test factory_bootstrap_short_policy() fail {
  bootstrap(
    boot_ref(),
    fac,
    Transaction {
      ..boot_tx(),
      outputs: [factory_at(fac, Factory { draw_policy: #"abab", preset })],
    },
  )
}

test factory_bootstrap_extra_asset() fail {
  let o = factory_out()
  bootstrap(
    boot_ref(),
    fac,
    Transaction {
      ..boot_tx(),
      outputs: [Output { ..o, value: assets.add(o.value, p, "x", 1) }],
    },
  )
}

test factory_bootstrap_two_outputs() fail {
  bootstrap(
    boot_ref(),
    fac,
    Transaction { ..boot_tx(), outputs: [factory_out(), factory_out()] },
  )
}

// ---------- Create (references the factory, mints pot and node) ----------

fn pot0() -> Pot {
  Pot { terms: terms(), status: Open, nodes: None, closed: 0 }
}

/// Node 1 of the default (capped) draw, holding every unrefunded price.
fn node(
  sold: Int,
  refunded: Int,
  acc: ByteArray,
  contributions: Int,
  frozen: Option<Frozen>,
) -> Node {
  Node {
    terms: terms(),
    h: 1,
    sold,
    refunded,
    held: ( sold - refunded ) * terms().price,
    acc,
    contributions,
    funder: None,
    split: None,
    frozen,
  }
}

fn node0() -> Node {
  node(0, 0, acc0(magic, p, draw(), 1), 0, None)
}

fn pot_out(pot: Pot, lovelace: Int) -> Output {
  at_script(lovelace, draw(), pot)
}

fn node_out(n: Node) -> Output {
  at_script(3_000_000 + n.held, node_name(draw(), n.h), n)
}

/// Create for any terms `t`, valid in [from, to).
fn create_for(t: Terms, from: Int, to: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(seed_ref(), pay(key_address(creator_key), 30_000_000))],
    reference_inputs: [input(factory_ref(), factory_out()), settings_ref(False)],
    outputs: [
      at_script(
        11_000_000,
        draw(),
        Pot { terms: t, status: Open, nodes: None, closed: 0 },
      ),
      at_script(
        3_000_000,
        node_name(draw(), 1),
        Node {
          terms: t,
          h: 1,
          sold: 0,
          refunded: 0,
          held: 0,
          acc: acc0(magic, p, draw(), 1),
          contributions: 0,
          funder: None,
          split: None,
          frozen: None,
        },
      ),
      pay(key_address(creator_key), 15_000_000),
    ],
    mint: assets.from_asset(p, draw(), 1)
      |> assets.add(p, node_name(draw(), 1), 1),
    extra_signatories: [creator_key],
    validity_range: range(from, to),
  }
}

fn create_tx() -> Transaction {
  create_for(terms(), first, first + 180_000)
}

fn create_action() {
  Create(terms(), seed_ref(), factory_ref())
}

/// Create with a creator's choice of price, close and cap, valid in
/// [first, first + 180 s).
fn creates(price: Int, close: Int, cap: Int) -> Bool {
  let t = terms_with(price, close, cap)
  ok(
    Create(t, seed_ref(), factory_ref()),
    create_for(t, first, first + 180_000),
  )
}

test seal_draw_create_ok() {
  ok(create_action(), create_tx())
}

test create_paused() fail {
  ok(
    create_action(),
    Transaction {
      ..create_tx(),
      reference_inputs: [
        input(factory_ref(), factory_out()),
        settings_ref(True),
      ],
    },
  )
}

test create_without_settings() fail {
  ok(
    create_action(),
    Transaction {
      ..create_tx(),
      reference_inputs: [input(factory_ref(), factory_out())],
    },
  )
}

test create_without_factory() fail {
  ok(
    create_action(),
    Transaction { ..create_tx(), reference_inputs: [settings_ref(False)] },
  )
}

test create_factory_for_another_policy() fail {
  ok(
    create_action(),
    Transaction {
      ..create_tx(),
      reference_inputs: [
        input(
          factory_ref(),
          factory_at(fac, Factory { draw_policy: #"cdcd", preset }),
        ),
        settings_ref(False),
      ],
    },
  )
}

test create_counterfeit_factory() fail {
  let o = factory_out()
  ok(
    create_action(),
    Transaction {
      ..create_tx(),
      reference_inputs: [
        input(
          factory_ref(),
          Output { ..o, value: assets.from_lovelace(2_000_000) },
        ),
        settings_ref(False),
      ],
    },
  )
}

test create_factory_of_another_release() fail {
  let other = #"fefefefefefefefefefefefefefefefefefefefefefefefefefefefe"
  ok(
    create_action(),
    Transaction {
      ..create_tx(),
      reference_inputs: [
        input(
          factory_ref(),
          factory_at(other, Factory { draw_policy: p, preset }),
        ),
        settings_ref(False),
      ],
    },
  )
}

test create_not_signed() fail {
  ok(create_action(), Transaction { ..create_tx(), extra_signatories: [] })
}

test create_seed_not_the_creators() fail {
  ok(
    create_action(),
    Transaction {
      ..create_tx(),
      inputs: [input(seed_ref(), pay(key_address(other_key), 30_000_000))],
    },
  )
}

test create_draw_id_of_another_seed() fail {
  let t = Terms { ..terms(), draw_id: draw_id_of(ref(1, 1)) }
  ok(Create(t, seed_ref(), factory_ref()), create_tx())
}

test create_extra_mint() fail {
  ok(
    create_action(),
    Transaction {
      ..create_tx(),
      mint: assets.add(create_tx().mint, p, receipt_name(draw(), 1, 0), 1),
    },
  )
}

test create_pot_short() fail {
  let tx = create_tx()
  ok(
    create_action(),
    Transaction {
      ..tx,
      outputs: [pot_out(pot0(), 10_999_999), ..list.drop(tx.outputs, 1)],
    },
  )
}

test create_valid_past_close() fail {
  ok(create_action(), create_for(terms(), first, close() + 1))
}

test create_unbounded_validity() fail {
  let tx = create_tx()
  ok(
    create_action(),
    Transaction { ..tx, validity_range: interval.after(first) },
  )
}

test create_spends_a_draw_input() fail {
  let tx = create_tx()
  ok(
    create_action(),
    Transaction {
      ..tx,
      inputs: [input(ref(4, 4), node_out(node0())), ..tx.inputs],
    },
  )
}

// Ticket price: at least max(7 ADA, Settings' minimum), at most 100,000 ADA.

test create_price_of_the_creators_choice() {
  creates(42_500_000, first + 900_000, 8)
}

test create_price_at_settings_minimum() {
  creates(8_000_000, first + 900_000, 8)
}

test create_price_below_settings_minimum() fail {
  creates(7_999_999, first + 900_000, 8)
}

test create_price_at_maximum() {
  creates(max_price, first + 900_000, 8)
}

test create_price_above_maximum() fail {
  creates(max_price + 1, first + 900_000, 8)
}

test create_price_below_hard_minimum_even_if_settings_allow() fail {
  let t = terms_with(6_999_999, first + 900_000, 8)
  ok(
    Create(t, seed_ref(), factory_ref()),
    Transaction {
      ..create_for(t, first, first + 180_000),
      reference_inputs: [
        input(factory_ref(), factory_out()),
        settings_with(Params { ..params(False), min_ticket_price: 0 }),
      ],
    },
  )
}

// Sale length: 10 minutes to 30 days, measured from the latest and earliest
// moments the transaction can land; Settings can only narrow it.

test create_shortest_sale() {
  creates(10_000_000, first + 180_000 + 600_000, 8)
}

test create_sale_one_second_short() fail {
  creates(10_000_000, first + 180_000 + 599_000, 8)
}

test create_longest_sale() {
  creates(10_000_000, first + 2_592_000_000, 8)
}

test create_sale_one_second_too_long() fail {
  creates(10_000_000, first + 2_592_001_000, 8)
}

test create_close_not_slot_aligned() fail {
  creates(10_000_000, first + 900_500, 8)
}

test create_settings_raise_shortest_sale() fail {
  let t = terms()
  ok(
    create_action(),
    Transaction {
      ..create_for(t, first, first + 180_000),
      reference_inputs: [
        input(factory_ref(), factory_out()),
        settings_with(Params { ..params(False), min_sale_ms: 3_600_000 }),
      ],
    },
  )
}

test create_settings_lower_longest_sale() fail {
  let t = terms_with(10_000_000, first + 7_200_000, 8)
  ok(
    Create(t, seed_ref(), factory_ref()),
    Transaction {
      ..create_for(t, first, first + 180_000),
      reference_inputs: [
        input(factory_ref(), factory_out()),
        settings_with(Params { ..params(False), max_sale_ms: 3_600_000 }),
      ],
    },
  )
}

// Ticket cap: 1 to 2^24.

test create_one_ticket_cap() {
  creates(10_000_000, first + 900_000, 1)
}

test create_largest_cap() {
  creates(10_000_000, first + 900_000, max_tickets)
}

test create_cap_zero() fail {
  creates(10_000_000, first + 900_000, 0)
}

test create_cap_above_encoding() fail {
  creates(10_000_000, first + 900_000, max_tickets + 1)
}

// Everything except price, close and cap is fixed by the release.

test create_shorter_seal_window() fail {
  let t = Terms { ..terms(), seal_end: close() + 180_000 }
  ok(
    Create(t, seed_ref(), factory_ref()),
    create_for(t, first, first + 180_000),
  )
}

test create_earlier_refunds() fail {
  let t = Terms { ..terms(), refund_at: terms().seal_end + 60_000 }
  ok(
    Create(t, seed_ref(), factory_ref()),
    create_for(t, first, first + 180_000),
  )
}

test create_fewer_iterations() fail {
  let t = Terms { ..terms(), iterations: 1023 }
  ok(
    Create(t, seed_ref(), factory_ref()),
    create_for(t, first, first + 180_000),
  )
}

test create_smaller_seed() fail {
  let t = Terms { ..terms(), seed: 2_000_000 }
  ok(
    Create(t, seed_ref(), factory_ref()),
    create_for(t, first, first + 180_000),
  )
}

test create_older_preset() fail {
  let t = Terms { ..terms(), preset: 2 }
  ok(
    Create(t, seed_ref(), factory_ref()),
    create_for(t, first, first + 180_000),
  )
}

test create_deadlines_follow_the_release_timing() {
  let t = terms()
  t.seal_end == t.close + 1_024_000 && t.refund_at == t.seal_end + 21_600_000 && t.iterations == 1024
}

// A sale of at most W has no seal window and T = sale × rate; a longer one
// gets the full window and T = W × rate.

test create_short_sale_has_no_seal_window() {
  let t = terms_with(10_000_000, first + 900_000, 8)
  t.seal_end == t.close && t.refund_at == t.close + 21_600_000 && t.iterations == 900
}

test create_sale_of_exactly_w_has_no_seal_window() {
  let t = terms_with(10_000_000, first + 1_024_000, 8)
  t.seal_end == t.close && t.iterations == 1024
}

test create_sale_just_over_w_has_the_window() {
  let t = terms_with(10_000_000, first + 1_025_000, 8)
  t.seal_end == t.close + 1_024_000 && t.iterations == 1024
}

test create_short_sale_ok() {
  creates(10_000_000, first + 900_000, 8)
}

test create_long_sale_ok() {
  creates(10_000_000, first + 7_200_000, 8)
}

// The sale is measured from the earliest validity: terms computed from a
// later start (a shorter sale, so a smaller T) are refused.
test create_sale_measured_from_a_later_start() fail {
  let t = terms_for(
    draw(),
    key_address(creator_key),
    10_000_000,
    first + 60_000,
    first + 900_000,
    8,
    timing(),
  )
  ok(
    Create(t, seed_ref(), factory_ref()),
    create_for(t, first, first + 180_000),
  )
}

test create_short_sale_with_a_seal_window() fail {
  let t = Terms {
    ..terms_with(10_000_000, first + 900_000, 8),
    seal_end: first + 900_000 + 1_024_000,
  }
  ok(
    Create(t, seed_ref(), factory_ref()),
    create_for(t, first, first + 180_000),
  )
}

// ---------- Orders: Fill and Cancel ----------

fn order() -> Order {
  Order {
    draw_id: draw(),
    owner: key_address(owner_key),
    holder: key_address(holder_key),
  }
}

fn order_out(o: Order, lovelace: Int) -> Output {
  Output {
    address: script(),
    value: assets.from_lovelace(lovelace),
    datum: InlineDatum(o),
    reference_script: None,
  }
}

fn order_ref() -> OutputReference {
  ref(10, 2)
}

fn node_ref() -> OutputReference {
  ref(3, 1)
}

fn fill_tx(n: Node, o: Order, lovelace: Int) -> Transaction {
  let name = receipt_name(draw(), n.h, n.sold)
  let next = Node {
    ..n,
    sold: n.sold + 1,
    held: n.held + n.terms.price,
    acc: fill_acc(n.acc, name, order_ref()),
  }
  Transaction {
    ..placeholder,
    inputs: [
      input(node_ref(), node_out(n)),
      input(order_ref(), order_out(o, lovelace)),
      fee(),
    ],
    outputs: [
      node_out(next),
      Output {
        address: o.holder,
        value: assets.from_lovelace(3_000_000) |> assets.add(p, name, 1),
        datum: NoDatum,
        reference_script: None,
      },
      pay(key_address(other_key), 49_000_000),
    ],
    mint: assets.from_asset(p, name, 1),
    validity_range: range(first + 60_000, close()),
  }
}

fn fill_action() {
  Fill(node_ref(), order_ref(), None)
}

test fill_first_ticket() {
  ok(fill_action(), fill_tx(node0(), order(), 13_000_000))
}

test fill_eighth_ticket() {
  ok(fill_action(), fill_tx(node(7, 0, #"aa", 0, None), order(), 13_000_000))
}

test fill_ninth_ticket() fail {
  ok(fill_action(), fill_tx(node(8, 0, #"aa", 0, None), order(), 13_000_000))
}

test fill_order_spend_delegates() {
  spend_ok(Delegate, order_ref(), fill_tx(node0(), order(), 13_000_000))
}

test fill_valid_at_close() fail {
  ok(
    fill_action(),
    Transaction {
      ..fill_tx(node0(), order(), 13_000_000),
      validity_range: range(first + 60_000, close() + 1),
    },
  )
}

test fill_underfunded_order() fail {
  ok(fill_action(), fill_tx(node0(), order(), 12_999_999))
}

test fill_overfunded_order() fail {
  ok(fill_action(), fill_tx(node0(), order(), 13_000_001))
}

test fill_order_of_another_draw() fail {
  ok(
    fill_action(),
    fill_tx(
      node0(),
      Order { ..order(), draw_id: draw_id_of(ref(1, 1)) },
      13_000_000,
    ),
  )
}

test fill_receipt_to_another_holder() fail {
  let tx = fill_tx(node0(), order(), 13_000_000)
  expect [n, r, ..rest] = tx.outputs
  ok(
    fill_action(),
    Transaction {
      ..tx,
      outputs: [n, Output { ..r, address: key_address(other_key) }, ..rest],
    },
  )
}

test fill_receipt_ada_short() fail {
  let tx = fill_tx(node0(), order(), 13_000_000)
  expect [n, r, ..rest] = tx.outputs
  ok(
    fill_action(),
    Transaction {
      ..tx,
      outputs: [
        n,
        Output { ..r, value: assets.add(r.value, #"", #"", -1) },
        ..rest
      ],
    },
  )
}

test fill_wrong_accumulator() fail {
  let tx = fill_tx(node0(), order(), 13_000_000)
  let n = node0()
  let bad = Node { ..n, sold: 1, acc: #"00" }
  ok(
    fill_action(),
    Transaction { ..tx, outputs: [node_out(bad), ..list.drop(tx.outputs, 1)] },
  )
}

test fill_frozen_node() fail {
  ok(
    fill_action(),
    fill_tx(
      node(0, 0, #"aa", 0, Some(Frozen(#"bb", 0, 0, 1))),
      order(),
      13_000_000,
    ),
  )
}

test fill_two_receipts() fail {
  let tx = fill_tx(node0(), order(), 13_000_000)
  ok(
    fill_action(),
    Transaction {
      ..tx,
      mint: assets.from_asset(p, receipt_name(draw(), 1, 0), 2),
    },
  )
}

test fill_order_with_a_token() fail {
  let o = order_out(order(), 13_000_000)
  let tx = fill_tx(node0(), order(), 13_000_000)
  ok(
    fill_action(),
    Transaction {
      ..tx,
      inputs: [
        input(node_ref(), node_out(node0())),
        input(
          order_ref(),
          Output { ..o, value: assets.add(o.value, #"0101", #"", 1) },
        ),
        fee(),
      ],
    },
  )
}

fn cancel_tx(o: Output, to: Address, lovelace: Int, signers) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(order_ref(), o), fee()],
    outputs: [pay(to, lovelace)],
    extra_signatories: signers,
  }
}

test seal_draw_cancel_ok() {
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(
      order_out(order(), 8_000_000),
      key_address(owner_key),
      8_000_000,
      [owner_key],
    ),
  )
}

test cancel_after_close_and_any_draw_state() {
  spend_ok(
    Cancel,
    order_ref(),
    Transaction {
      ..cancel_tx(
        order_out(order(), 8_000_000),
        key_address(owner_key),
        8_000_000,
        [owner_key],
      ),
      validity_range: from(refund_at() + 1),
    },
  )
}

test cancel_malformed_value_still_returns() {
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(
      order_out(order(), 9_500_000),
      key_address(owner_key),
      9_500_000,
      [owner_key],
    ),
  )
}

test cancel_unsigned() fail {
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(
      order_out(order(), 8_000_000),
      key_address(owner_key),
      8_000_000,
      [holder_key],
    ),
  )
}

test cancel_to_holder() fail {
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(
      order_out(order(), 8_000_000),
      key_address(holder_key),
      8_000_000,
      [owner_key],
    ),
  )
}

test cancel_short() fail {
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(
      order_out(order(), 8_000_000),
      key_address(owner_key),
      7_999_999,
      [owner_key],
    ),
  )
}

test cancel_never_spends_a_node() fail {
  let n = node_out(node0())
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(
      Output { ..n, datum: InlineDatum(order()) },
      key_address(owner_key),
      3_000_000,
      [owner_key],
    ),
  )
}

// ---------- Contributions and merge ----------

const nonce =
  #"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

fn sold3() -> Node {
  node(3, 0, #"a3a3", 0, None)
}

fn contribute_tx(n: Node, lo: Int, hi: Int, k: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(node_ref(), node_out(n)), fee()],
    outputs: [
      node_out(
        Node {
          ..n,
          acc: seal_acc(n.acc, k),
          contributions: n.contributions + 1,
        },
      ),
      pay(key_address(other_key), 49_000_000),
    ],
    validity_range: range(lo, hi),
  }
}

test contribute_at_close() {
  spend_ok(
    Contribute(nonce),
    node_ref(),
    contribute_tx(sold3(), close(), close() + 60_000, nonce),
  )
}

test contribute_second() {
  let n = Node { ..sold3(), contributions: 1 }
  spend_ok(
    Contribute(nonce),
    node_ref(),
    contribute_tx(n, close() + 1_000, seal_end(), nonce),
  )
}

test contribute_zero_sales() {
  spend_ok(
    Contribute(nonce),
    node_ref(),
    contribute_tx(node0(), close(), seal_end(), nonce),
  )
}

test contribute_before_close() fail {
  spend_ok(
    Contribute(nonce),
    node_ref(),
    contribute_tx(sold3(), close() - 1_000, seal_end(), nonce),
  )
}

test contribute_valid_past_seal_end() fail {
  spend_ok(
    Contribute(nonce),
    node_ref(),
    contribute_tx(sold3(), close(), seal_end() + 1, nonce),
  )
}

test contribute_short_nonce() fail {
  let k = bytearray.drop(nonce, 1)
  spend_ok(
    Contribute(k),
    node_ref(),
    contribute_tx(sold3(), close(), seal_end(), k),
  )
}

test contribute_count_unchanged() fail {
  let n = sold3()
  let tx = contribute_tx(n, close(), seal_end(), nonce)
  spend_ok(
    Contribute(nonce),
    node_ref(),
    Transaction {
      ..tx,
      outputs: [
        node_out(Node { ..n, acc: seal_acc(n.acc, nonce) }),
        ..list.drop(tx.outputs, 1)
      ],
    },
  )
}

test contribute_after_freeze() fail {
  let n = Node { ..sold3(), frozen: Some(Frozen(#"bb", 0, 0, 1)) }
  spend_ok(
    Contribute(nonce),
    node_ref(),
    contribute_tx(n, close(), seal_end(), nonce),
  )
}

test contribute_with_a_mint() fail {
  spend_ok(
    Contribute(nonce),
    node_ref(),
    Transaction {
      ..contribute_tx(sold3(), close(), seal_end(), nonce),
      mint: assets.from_asset(p, receipt_name(draw(), 1, 3), 1),
    },
  )
}

// ---------- Splits (any fill of an uncapped draw may split its node) ----------

/// The default draw without a ticket cap: nodes may split.
fn uterms() -> Terms {
  terms_with(10_000_000, first + 1_200_000, max_tickets)
}

fn fresh(t: Terms, h: Int, funder) -> Node {
  Node {
    terms: t,
    h,
    sold: 0,
    refunded: 0,
    held: 0,
    acc: acc0(magic, p, draw(), h),
    contributions: 0,
    funder,
    split: None,
    frozen: None,
  }
}

fn node_out_for(n: Node) -> Output {
  at_script(3_000_000 + n.held, node_name(draw(), n.h), n)
}

/// A fill of `n` that splits it, paying the reward to `rewardee`.
fn split_tx(n: Node, rewardee: Address) -> Transaction {
  let t = n.terms
  let name = receipt_name(draw(), n.h, n.sold)
  let l = 2 * n.h
  let next = Node {
    ..n,
    sold: n.sold + 1,
    held: n.held + t.price - split_cost,
    acc: fill_acc(n.acc, name, order_ref()),
    split: Some(n.sold),
  }
  Transaction {
    ..placeholder,
    inputs: [
      input(node_ref(), node_out_for(n)),
      input(order_ref(), order_out(order(), t.price + 3_000_000)),
      fee(),
    ],
    outputs: [
      node_out_for(next),
      Output {
        address: key_address(holder_key),
        value: assets.from_lovelace(3_000_000) |> assets.add(p, name, 1),
        datum: NoDatum,
        reference_script: None,
      },
      node_out_for(fresh(t, l, Some(key_address(holder_key)))),
      node_out_for(fresh(t, l + 1, Some(key_address(holder_key)))),
      pay(rewardee, split_reward),
      pay(key_address(other_key), 49_000_000),
    ],
    mint: assets.from_asset(p, name, 1)
      |> assets.add(p, node_name(draw(), l), 1)
      |> assets.add(p, node_name(draw(), l + 1), 1),
    validity_range: range(first + 60_000, close()),
  }
}

fn splits(n: Node) -> Bool {
  ok(
    Fill(node_ref(), order_ref(), Some(key_address(other_key))),
    split_tx(n, key_address(other_key)),
  )
}

test split_first_fill() {
  splits(fresh(uterms(), 1, None))
}

test split_a_later_fill() {
  splits(Node { ..fresh(uterms(), 1, None), sold: 4, held: 40_000_000 })
}

test split_a_child() {
  splits(fresh(uterms(), 2, Some(key_address(owner_key))))
}

test split_deepest_parent() {
  splits(fresh(uterms(), 511, Some(key_address(owner_key))))
}

test split_past_the_last_level() fail {
  splits(fresh(uterms(), 512, Some(key_address(owner_key))))
}

test split_twice() fail {
  splits(Node { ..fresh(uterms(), 1, None), sold: 1, split: Some(0) })
}

test split_capped_draw() fail {
  splits(fresh(terms(), 1, None))
}

test split_at_exactly_the_cost() {
  splits(fresh(terms_with(split_cost, first + 1_200_000, max_tickets), 1, None))
}

test split_leaving_unpayable_dust() fail {
  splits(fresh(terms_with(7_500_000, first + 1_200_000, max_tickets), 1, None))
}

test split_reward_short() fail {
  let tx = split_tx(fresh(uterms(), 1, None), key_address(other_key))
  expect [a, b, c, d, _, ..rest] = tx.outputs
  ok(
    Fill(node_ref(), order_ref(), Some(key_address(other_key))),
    Transaction {
      ..tx,
      outputs: [a, b, c, d, pay(key_address(other_key), 999_999), ..rest],
    },
  )
}

test split_reward_to_another() fail {
  ok(
    Fill(node_ref(), order_ref(), Some(key_address(other_key))),
    split_tx(fresh(uterms(), 1, None), key_address(owner_key)),
  )
}

test split_child_funded_by_another() fail {
  let t = uterms()
  let tx = split_tx(fresh(t, 1, None), key_address(other_key))
  expect [a, b, _, d, ..rest] = tx.outputs
  ok(
    Fill(node_ref(), order_ref(), Some(key_address(other_key))),
    Transaction {
      ..tx,
      outputs: [
        a,
        b,
        node_out_for(fresh(t, 2, Some(key_address(other_key)))),
        d,
        ..rest
      ],
    },
  )
}

test split_node_keeps_the_whole_price() fail {
  let n = fresh(uterms(), 1, None)
  let tx = split_tx(n, key_address(other_key))
  expect [_, ..rest] = tx.outputs
  let name = receipt_name(draw(), 1, 0)
  ok(
    Fill(node_ref(), order_ref(), Some(key_address(other_key))),
    Transaction {
      ..tx,
      outputs: [
        node_out_for(
          Node {
            ..n,
            sold: 1,
            held: 10_000_000,
            acc: fill_acc(n.acc, name, order_ref()),
            split: Some(0),
          },
        ),
        ..rest
      ],
    },
  )
}

test split_without_minting_the_children() fail {
  let tx = split_tx(fresh(uterms(), 1, None), key_address(other_key))
  ok(
    Fill(node_ref(), order_ref(), Some(key_address(other_key))),
    Transaction {
      ..tx,
      mint: assets.from_asset(p, receipt_name(draw(), 1, 0), 1),
    },
  )
}

test fill_a_child_node() {
  let n = fresh(uterms(), 3, Some(key_address(owner_key)))
  ok(fill_action(), fill_tx(n, order(), 13_000_000))
}

test fill_unsplit_with_child_tokens() fail {
  let tx = fill_tx(fresh(uterms(), 1, None), order(), 13_000_000)
  ok(
    fill_action(),
    Transaction {
      ..tx,
      mint: tx.mint |> assets.add(p, node_name(draw(), 2), 1),
    },
  )
}

// ---------- A three-node tree: node 1 split on its first ticket ----------
//
// Node 1 sold 2 (ticket 0 paid the split), node 2 sold 1, node 3 none.
// Pre-order: node 1's tickets 0 and 1, then node 2's ticket 0.

fn t1() -> Node {
  Node {
    ..fresh(terms(), 1, None),
    sold: 2,
    held: 20_000_000 - split_cost,
    split: Some(0),
  }
}

fn t2() -> Node {
  Node {
    ..fresh(terms(), 2, Some(key_address(holder_key))),
    sold: 1,
    held: 10_000_000,
  }
}

fn t3() -> Node {
  fresh(terms(), 3, Some(key_address(holder_key)))
}

fn leaf(n: Node) -> Frozen {
  Frozen {
    digest: node_digest(n.h, n.acc, n.sold, n.contributions, no_child, no_child),
    left: 0,
    right: 0,
    nodes: 1,
  }
}

fn f2() -> Node {
  Node { ..t2(), frozen: Some(leaf(t2())) }
}

fn f3() -> Node {
  Node { ..t3(), frozen: Some(leaf(t3())) }
}

fn root_frozen() -> Frozen {
  let n = t1()
  Frozen {
    digest: node_digest(
      1,
      n.acc,
      2,
      0,
      child_entry(leaf(t2()).digest, 1),
      child_entry(leaf(t3()).digest, 0),
    ),
    left: 1,
    right: 0,
    nodes: 3,
  }
}

fn f1() -> Node {
  Node { ..t1(), frozen: Some(root_frozen()) }
}

fn tree_root() -> ByteArray {
  transcript_root(magic, p, draw(), root_frozen().digest, 3)
}

fn ref_of(h: Int) -> OutputReference {
  ref(30, h)
}

fn at_ref(n: Node) -> Input {
  input(ref_of(n.h), node_out(n))
}

// ---------- Contributions and merge ----------

fn merge_tx(n: Node, lo: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(node_ref(), node_out(n)), fee()],
    outputs: [node_out(Node { ..n, frozen: Some(leaf(n)) })],
    validity_range: from(lo),
  }
}

test merge_at_seal_end() {
  spend_ok(Merge(0), node_ref(), merge_tx(sold3(), seal_end()))
}

test merge_before_seal_end() fail {
  spend_ok(Merge(0), node_ref(), merge_tx(sold3(), seal_end() - 1))
}

test merge_twice() fail {
  spend_ok(
    Merge(0),
    node_ref(),
    merge_tx(Node { ..sold3(), frozen: Some(leaf(sold3())) }, seal_end()),
  )
}

test merge_wrong_digest() fail {
  let tx = merge_tx(sold3(), seal_end())
  spend_ok(
    Merge(0),
    node_ref(),
    Transaction {
      ..tx,
      outputs: [
        node_out(
          Node { ..sold3(), frozen: Some(Frozen { ..leaf(sold3()), left: 1 }) },
        ),
      ],
    },
  )
}

test merge_with_a_mint() fail {
  spend_ok(
    Merge(0),
    node_ref(),
    Transaction {
      ..merge_tx(sold3(), seal_end()),
      mint: assets.from_asset(p, receipt_name(draw(), 1, 3), 1),
    },
  )
}

fn merge_parent_tx(kids: List<Input>, out: Frozen) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [at_ref(t1()), fee()],
    reference_inputs: kids,
    outputs: [node_out(Node { ..t1(), frozen: Some(out) })],
    validity_range: from(seal_end()),
  }
}

test merge_parent_after_its_children() {
  spend_ok(
    Merge(0),
    ref_of(1),
    merge_parent_tx([at_ref(f2()), at_ref(f3())], root_frozen()),
  )
}

test merge_parent_with_a_child_unfrozen() fail {
  spend_ok(
    Merge(0),
    ref_of(1),
    merge_parent_tx([at_ref(f2()), at_ref(t3())], root_frozen()),
  )
}

test merge_parent_without_a_child() fail {
  spend_ok(Merge(0), ref_of(1), merge_parent_tx([at_ref(f2())], root_frozen()))
}

test merge_parent_miscounting_the_left() fail {
  spend_ok(
    Merge(0),
    ref_of(1),
    merge_parent_tx(
      [at_ref(f2()), at_ref(f3())],
      Frozen { ..root_frozen(), left: 2 },
    ),
  )
}

test merge_parent_miscounting_nodes() fail {
  spend_ok(
    Merge(0),
    ref_of(1),
    merge_parent_tx(
      [at_ref(f2()), at_ref(f3())],
      Frozen { ..root_frozen(), nodes: 2 },
    ),
  )
}

test merge_parent_with_another_draws_child() fail {
  let other = Node { ..f2(), terms: uterms() }
  spend_ok(
    Merge(0),
    ref_of(1),
    merge_parent_tx([at_ref(other), at_ref(f3())], root_frozen()),
  )
}

fn merge_both_tx(i2: Int, i3: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [at_ref(t2()), at_ref(t3()), fee()],
    outputs: [node_out(f2()), node_out(f3())],
    validity_range: from(seal_end()),
  }
    |> fn(tx) {
        Transaction {
          ..tx,
          redeemers: [
            Pair(
              Spend(ref_of(2)),
              {
                let d: Data = Merge(i2)
                d
              },
            ),
            Pair(
              Spend(ref_of(3)),
              {
                let d: Data = Merge(i3)
                d
              },
            ),
          ],
        }
      }
}

test merge_two_leaves_in_one_transaction() {
  let tx = merge_both_tx(0, 1)
  spend_ok(Merge(0), ref_of(2), tx) && spend_ok(Merge(1), ref_of(3), tx)
}

test merge_two_leaves_into_one_output() fail {
  let tx = merge_both_tx(0, 0)
  spend_ok(Merge(0), ref_of(2), tx) && spend_ok(Merge(0), ref_of(3), tx)
}

// ---------- Verification, settlement ----------

fn frozen3() -> Node {
  Node { ..sold3(), frozen: Some(leaf(sold3())) }
}

fn root3() -> ByteArray {
  transcript_root(magic, p, draw(), leaf(sold3()).digest, 3)
}

const y = Form { a: 1, b: 1 }

fn anchor() -> OutputReference {
  ref(9, 0)
}

fn vstate(phase) -> Verify {
  Verify {
    terms: terms(),
    root: root3(),
    total: 3,
    y,
    y_ser: bqfc(y),
    proof: y,
    disc: -7,
    ell: 11,
    phase,
    anchor: anchor(),
    starter: key_address(starter_key),
  }
}

fn vname() -> ByteArray {
  verify_name(p, draw(), anchor())
}

fn begin_tx(v: Verify, lo: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(anchor(), pay(key_address(starter_key), 20_000_000))],
    reference_inputs: [
      input(ref(2, 0), pot_out(pot0(), 11_000_000)),
      input(node_ref(), node_out(frozen3())),
    ],
    outputs: [
      at_script(verify_deposit, vname(), v),
      pay(key_address(starter_key), 7_000_000),
    ],
    mint: assets.from_asset(p, vname(), 1),
    validity_range: range(lo, lo + 120_000),
  }
}

test seal_draw_begin_ok() {
  ok(Begin(vstate(Encode), anchor()), begin_tx(vstate(Encode), seal_end()))
}

test begin_on_a_tree() {
  let v = Verify { ..vstate(Encode), root: tree_root() }
  ok(
    Begin(v, anchor()),
    Transaction {
      ..begin_tx(v, seal_end()),
      reference_inputs: [
        input(ref(2, 0), pot_out(pot0(), 11_000_000)),
        at_ref(f1()),
      ],
    },
  )
}

test begin_on_a_tree_with_one_subtree_left_out() fail {
  let v = Verify {
    ..vstate(Encode),
    root: transcript_root(magic, p, draw(), root_frozen().digest, 2),
    total: 2,
  }
  ok(
    Begin(v, anchor()),
    Transaction {
      ..begin_tx(v, seal_end()),
      reference_inputs: [
        input(ref(2, 0), pot_out(pot0(), 11_000_000)),
        at_ref(f1()),
      ],
    },
  )
}

test begin_on_a_frozen_child() fail {
  let v = Verify {
    ..vstate(Encode),
    root: transcript_root(magic, p, draw(), leaf(t2()).digest, 1),
    total: 1,
  }
  ok(
    Begin(v, anchor()),
    Transaction {
      ..begin_tx(v, seal_end()),
      reference_inputs: [
        input(ref(2, 0), pot_out(pot0(), 11_000_000)),
        at_ref(f2()),
      ],
    },
  )
}

test begin_before_seal_end() fail {
  ok(Begin(vstate(Encode), anchor()), begin_tx(vstate(Encode), seal_end() - 1))
}

test begin_valid_past_refund_at() fail {
  ok(
    Begin(vstate(Encode), anchor()),
    begin_tx(vstate(Encode), refund_at() - 60_000),
  )
}

test seal_draw_begin_wrong_root() fail {
  let v = Verify { ..vstate(Encode), root: #"00" }
  ok(Begin(v, anchor()), begin_tx(v, seal_end()))
}

test begin_root_of_another_magic() fail {
  let v = Verify {
    ..vstate(DiscCheck(0, 0)),
    root: transcript_root(42, p, draw(), leaf(sold3()).digest, 3),
  }
  ok(Begin(v, anchor()), begin_tx(v, seal_end()))
}

test begin_unfrozen_node() fail {
  let v = vstate(Encode)
  ok(
    Begin(v, anchor()),
    Transaction {
      ..begin_tx(v, seal_end()),
      reference_inputs: [
        input(ref(2, 0), pot_out(pot0(), 11_000_000)),
        input(node_ref(), node_out(sold3())),
      ],
    },
  )
}

test begin_zero_sales() fail {
  let n = node0()
  let z = Node { ..n, frozen: Some(leaf(n)) }
  let v = Verify {
    ..vstate(DiscCheck(0, 0)),
    total: 0,
    root: transcript_root(magic, p, draw(), leaf(n).digest, 0),
  }
  ok(
    Begin(v, anchor()),
    Transaction {
      ..begin_tx(v, seal_end()),
      reference_inputs: [
        input(ref(2, 0), pot_out(pot0(), 11_000_000)),
        input(node_ref(), node_out(z)),
      ],
    },
  )
}

fn pot_ref() -> OutputReference {
  ref(2, 0)
}

fn verify_ref() -> OutputReference {
  ref(9, 5)
}

fn winner() -> Int {
  winner_index(root3(), bqfc(y), 3)
}

fn settled() {
  Settled(winner(), 3, root3(), bqfc(y))
}

fn settle_tx(v: Verify, status) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(pot_ref(), pot_out(pot0(), 11_000_000)),
      input(verify_ref(), at_script(verify_deposit, vname(), v)),
      fee(),
    ],
    reference_inputs: [input(node_ref(), node_out(frozen3()))],
    outputs: [
      pot_out(Pot { ..pot0(), status, nodes: Some(1) }, 11_000_000),
      pay(key_address(starter_key), verify_deposit),
    ],
    mint: assets.from_asset(p, vname(), -1),
    validity_range: range(seal_end() + 600_000, seal_end() + 720_000),
  }
}

test seal_draw_settle_ok() {
  ok(Settle(pot_ref(), verify_ref()), settle_tx(vstate(Done), settled()))
}

test settle_records_the_wrong_node_count() fail {
  let tx = settle_tx(vstate(Done), settled())
  expect [_, ..rest] = tx.outputs
  ok(
    Settle(pot_ref(), verify_ref()),
    Transaction {
      ..tx,
      outputs: [
        pot_out(Pot { ..pot0(), status: settled(), nodes: Some(2) }, 11_000_000),
        ..rest
      ],
    },
  )
}

test settle_not_done() fail {
  ok(
    Settle(pot_ref(), verify_ref()),
    settle_tx(vstate(DiscCheck(0, 0)), settled()),
  )
}

test settle_other_winner() fail {
  ok(
    Settle(pot_ref(), verify_ref()),
    settle_tx(vstate(Done), Settled(( winner() + 1 ) % 3, 3, root3(), bqfc(y))),
  )
}

test settle_deposit_to_another() fail {
  let tx = settle_tx(vstate(Done), settled())
  ok(
    Settle(pot_ref(), verify_ref()),
    Transaction {
      ..tx,
      outputs: [
        pot_out(Pot { ..pot0(), status: settled(), nodes: Some(1) }, 11_000_000),
        pay(key_address(other_key), verify_deposit),
      ],
    },
  )
}

test settle_valid_past_refund_at() fail {
  ok(
    Settle(pot_ref(), verify_ref()),
    Transaction {
      ..settle_tx(vstate(Done), settled()),
      validity_range: range(refund_at() - 60_000, refund_at() + 1),
    },
  )
}

// ---------- Claim: seed to the winning receipt, by a path proof ----------

fn settled_pot() -> Pot {
  Pot { ..pot0(), status: settled(), nodes: Some(1) }
}

fn receipt_ref() -> OutputReference {
  ref(11, 1)
}

fn receipt_of(owner: ByteArray, h: Int, i: Int) -> Output {
  Output {
    address: key_address(owner),
    value: assets.from_lovelace(3_000_000)
      |> assets.add(p, receipt_name(draw(), h, i), 1),
    datum: NoDatum,
    reference_script: None,
  }
}

fn receipt_at(owner: ByteArray, index: Int) -> Output {
  receipt_of(owner, 1, index)
}

fn claim_on(owner: ByteArray, h: Int, i: Int, pot: Pot, path: List<Input>) {
  Transaction {
    ..placeholder,
    inputs: [
      input(pot_ref(), pot_out(pot, 11_000_000)),
      input(receipt_ref(), receipt_of(owner, h, i)),
    ],
    reference_inputs: path,
    outputs: [
      pot_out(Pot { ..pot, status: Claimed(key_address(owner), 3) }, 8_000_000),
      pay(key_address(owner), 3_000_000),
    ],
    mint: assets.from_asset(p, receipt_name(draw(), h, i), -1),
    extra_signatories: [owner],
  }
}

fn claim_tx(owner: ByteArray, index: Int, pot: Pot) -> Transaction {
  claim_on(owner, 1, index, pot, [input(node_ref(), node_out(frozen3()))])
}

fn claims(h: Int, i: Int) -> Bool {
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), h, i)),
    claim_tx(holder_key, i, settled_pot()),
  )
}

test claim_by_current_holder() {
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), 1, winner())),
    claim_tx(other_key, winner(), settled_pot()),
  )
}

test claim_losing_receipt() fail {
  let losing = ( winner() + 1 ) % 3
  claims(1, losing)
}

test claim_without_the_node() fail {
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), 1, winner())),
    Transaction {
      ..claim_tx(holder_key, winner(), settled_pot()),
      reference_inputs: [],
    },
  )
}

test claim_not_signed() fail {
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), 1, winner())),
    Transaction {
      ..claim_tx(holder_key, winner(), settled_pot()),
      extra_signatories: [other_key],
    },
  )
}

test claim_seed_short() fail {
  let tx = claim_tx(holder_key, winner(), settled_pot())
  expect [pot, ..] = tx.outputs
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), 1, winner())),
    Transaction {
      ..tx,
      outputs: [pot, pay(key_address(holder_key), 2_999_999)],
    },
  )
}

test claim_twice() fail {
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), 1, winner())),
    claim_tx(
      holder_key,
      winner(),
      Pot { ..settled_pot(), status: Claimed(key_address(holder_key), 3) },
    ),
  )
}

/// The tree's pot, settled on pre-order ticket `w`.
fn tree_pot(w: Int) -> Pot {
  Pot { ..pot0(), status: Settled(w, 3, tree_root(), bqfc(y)), nodes: Some(3) }
}

fn tree_claims(w: Int, h: Int, i: Int, path: List<Input>) -> Bool {
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), h, i)),
    claim_on(holder_key, h, i, tree_pot(w), path),
  )
}

test claim_in_the_root_node() {
  tree_claims(1, 1, 1, [at_ref(f1())])
}

test claim_in_the_left_child() {
  tree_claims(2, 2, 0, [at_ref(f1()), at_ref(f2())])
}

test claim_in_the_left_child_without_the_root() fail {
  tree_claims(2, 2, 0, [at_ref(f2())])
}

test claim_the_root_index_for_a_child_ticket() fail {
  tree_claims(2, 1, 2, [at_ref(f1())])
}

test claim_a_root_ticket_as_the_childs() fail {
  tree_claims(0, 2, 0, [at_ref(f1()), at_ref(f2())])
}

test claim_in_an_empty_right_child() fail {
  tree_claims(2, 3, 0, [at_ref(f1()), at_ref(f3())])
}

// ---------- Sweep: after the claim, node money to the winner ----------

fn claimed_pot(nodes: Int, closed: Int) -> Pot {
  Pot {
    ..pot0(),
    status: Claimed(key_address(holder_key), 3),
    nodes: Some(nodes),
    closed,
  }
}

fn sweep_tx(pot: Pot, nodes: List<Node>, pays: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(pot_ref(), pot_out(pot, 8_000_000)),
      ..list.map(nodes, at_ref)
    ],
    outputs: [
      pot_out(Pot { ..pot, closed: pot.closed + list.length(nodes) }, 8_000_000),
      ..pays
    ],
    mint: list.foldr(
      nodes,
      assets.zero,
      fn(n, m) { assets.add(m, p, node_name(draw(), n.h), -1) },
    ),
  }
}

fn sweeps(pot: Pot, nodes: List<Node>, pays: List<Output>) -> Bool {
  ok(
    Sweep(pot_ref(), list.map(nodes, fn(n) { ref_of(n.h) })),
    sweep_tx(pot, nodes, pays),
  )
}

test sweep_a_single_node_draw() {
  let n = Node { ..frozen3(), h: 1 }
  sweeps(
    claimed_pot(1, 0),
    [n],
    [
      pay(key_address(holder_key), 30_000_000),
      pay(key_address(creator_key), 3_000_000),
    ],
  )
}

test sweep_the_whole_tree_at_once() {
  sweeps(
    claimed_pot(3, 0),
    [f1(), f2(), f3()],
    [
      pay(key_address(holder_key), 29_000_000),
      pay(key_address(creator_key), 3_000_000),
    ],
  )
}

test sweep_one_child() {
  sweeps(claimed_pot(3, 0), [f2()], [pay(key_address(holder_key), 13_000_000)])
}

test sweep_an_empty_child() {
  sweeps(claimed_pot(3, 1), [f3()], [pay(key_address(holder_key), 3_000_000)])
}

test sweep_child_deposit_to_the_creator() fail {
  sweeps(
    claimed_pot(3, 0),
    [f2()],
    [
      pay(key_address(holder_key), 10_000_000),
      pay(key_address(creator_key), 3_000_000),
    ],
  )
}

test sweep_winner_short() fail {
  sweeps(claimed_pot(3, 0), [f2()], [pay(key_address(holder_key), 12_999_999)])
}

test sweep_before_the_claim() fail {
  sweeps(
    Pot { ..tree_pot(1), nodes: Some(3) },
    [f2()],
    [pay(key_address(holder_key), 13_000_000)],
  )
}

test sweep_miscounted() fail {
  let tx = sweep_tx(
    claimed_pot(3, 0),
    [f2()],
    [pay(key_address(holder_key), 13_000_000)],
  )
  expect [_, ..rest] = tx.outputs
  ok(
    Sweep(pot_ref(), [ref_of(2)]),
    Transaction {
      ..tx,
      outputs: [pot_out(claimed_pot(3, 0), 8_000_000), ..rest],
    },
  )
}

test sweep_nothing() fail {
  sweeps(claimed_pot(3, 0), [], [])
}

// ---------- Timeout path: refund, count, close, reclaim; discard ----------

fn refund_tx(n: Node, pot: Pot, lo: Int) -> Transaction {
  refund_of(n, 1, pot, lo, 10_000_000)
}

/// Holder of receipt `i` of node `n` refunds `amount`.
fn refund_of(n: Node, i: Int, pot: Pot, lo: Int, amount: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(node_ref(), node_out(n)),
      input(receipt_ref(), receipt_of(holder_key, n.h, i)),
    ],
    reference_inputs: [input(pot_ref(), pot_out(pot, 11_000_000))],
    outputs: [
      node_out(Node { ..n, refunded: n.refunded + 1, held: n.held - amount }),
      pay(key_address(holder_key), amount),
    ],
    mint: assets.from_asset(p, receipt_name(draw(), n.h, i), -1),
    extra_signatories: [holder_key],
    validity_range: from(lo),
  }
}

fn refunds(n: Node, i: Int, amount: Int) -> Bool {
  ok(
    Refund(node_ref(), receipt_ref(), receipt_name(draw(), n.h, i)),
    refund_of(n, i, pot0(), refund_at(), amount),
  )
}

test refund_at_deadline() {
  refunds(frozen3(), 1, 10_000_000)
}

test refund_unfrozen_node() {
  refunds(sold3(), 1, 10_000_000)
}

test refund_the_split_ticket_less_the_split_cost() {
  refunds(f1(), 0, 3_000_000)
}

test refund_the_split_ticket_in_full() fail {
  refunds(f1(), 0, 10_000_000)
}

test refund_another_root_ticket_in_full() {
  refunds(f1(), 1, 10_000_000)
}

test refund_a_child_ticket() {
  refunds(f2(), 0, 10_000_000)
}

test refund_a_receipt_of_another_node() fail {
  let n = f1()
  ok(
    Refund(node_ref(), receipt_ref(), receipt_name(draw(), 2, 0)),
    Transaction {
      ..refund_of(n, 1, pot0(), refund_at(), 10_000_000),
      inputs: [
        input(node_ref(), node_out(n)),
        input(receipt_ref(), receipt_of(holder_key, 2, 0)),
      ],
      mint: assets.from_asset(p, receipt_name(draw(), 2, 0), -1),
    },
  )
}

test refund_a_split_ticket_at_exactly_the_cost_pays_nothing() {
  let t = terms_with(split_cost, first + 1_200_000, max_tickets)
  let n = Node { ..fresh(t, 1, None), sold: 1, held: 0, split: Some(0) }
  let tx = refund_of(n, 0, Pot { ..pot0(), terms: t }, t.refund_at, 0)
  expect [node, _] = tx.outputs
  ok(
    Refund(node_ref(), receipt_ref(), receipt_name(draw(), 1, 0)),
    Transaction { ..tx, outputs: [node] },
  )
}

test seal_draw_refund_one_ms_early() fail {
  ok(
    Refund(node_ref(), receipt_ref(), receipt_name(draw(), 1, 1)),
    refund_tx(frozen3(), pot0(), refund_at() - 1),
  )
}

test refund_after_settlement() fail {
  ok(
    Refund(node_ref(), receipt_ref(), receipt_name(draw(), 1, 1)),
    refund_tx(frozen3(), settled_pot(), refund_at()),
  )
}

test refund_receipt_not_issued() fail {
  refunds(frozen3(), 5, 10_000_000)
}

test refund_paid_short() fail {
  refunds(frozen3(), 1, 9_999_999)
}

fn count_tx(root: Node, out: Pot) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(pot_ref(), pot_out(pot0(), 11_000_000)), fee()],
    reference_inputs: [at_ref(root)],
    outputs: [pot_out(out, 11_000_000)],
  }
}

test count_the_tree() {
  spend_ok(Count, pot_ref(), count_tx(f1(), Pot { ..pot0(), nodes: Some(3) }))
}

test count_wrong() fail {
  spend_ok(Count, pot_ref(), count_tx(f1(), Pot { ..pot0(), nodes: Some(2) }))
}

test count_before_the_root_is_frozen() fail {
  spend_ok(Count, pot_ref(), count_tx(t1(), Pot { ..pot0(), nodes: Some(1) }))
}

test count_from_a_child() fail {
  spend_ok(Count, pot_ref(), count_tx(f2(), Pot { ..pot0(), nodes: Some(1) }))
}

test count_twice() fail {
  let tx = count_tx(f1(), Pot { ..pot0(), nodes: Some(3) })
  spend_ok(
    Count,
    pot_ref(),
    Transaction {
      ..tx,
      inputs: [
        input(pot_ref(), pot_out(Pot { ..pot0(), nodes: Some(3) }, 11_000_000)),
        fee(),
      ],
    },
  )
}

fn refunded(n: Node) -> Node {
  Node { ..n, refunded: n.sold, held: 0 }
}

fn close_tx(
  pot: Pot,
  nodes: List<Node>,
  pays: List<Output>,
  lo: Int,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(pot_ref(), pot_out(pot, 11_000_000)),
      ..list.map(nodes, at_ref)
    ],
    outputs: [
      pot_out(
        Pot { ..pot, closed: pot.closed + list.length(nodes) },
        11_000_000,
      ),
      ..pays
    ],
    mint: list.foldr(
      nodes,
      assets.zero,
      fn(n, m) { assets.add(m, p, node_name(draw(), n.h), -1) },
    ),
    validity_range: from(lo),
  }
}

fn closes(pot: Pot, nodes: List<Node>, pays: List<Output>, lo: Int) -> Bool {
  ok(
    Close(pot_ref(), list.map(nodes, fn(n) { ref_of(n.h) })),
    close_tx(pot, nodes, pays, lo),
  )
}

fn counted(n: Int) -> Pot {
  Pot { ..pot0(), nodes: Some(n) }
}

test close_the_whole_tree() {
  closes(
    counted(3),
    [refunded(f1()), refunded(f2()), refunded(f3())],
    [
      pay(key_address(creator_key), 3_000_000),
      pay(key_address(holder_key), 3_000_000),
      pay(key_address(holder_key), 3_000_000),
    ],
    refund_at(),
  )
}

test close_a_child_deposit_to_the_creator() fail {
  closes(
    counted(3),
    [refunded(f2())],
    [pay(key_address(creator_key), 3_000_000)],
    refund_at(),
  )
}

test close_zero_sales() {
  let n = node0()
  closes(
    counted(1),
    [Node { ..n, frozen: Some(leaf(n)) }],
    [pay(key_address(creator_key), 3_000_000)],
    refund_at(),
  )
}

test close_before_the_count() fail {
  closes(
    pot0(),
    [refunded(f2())],
    [pay(key_address(holder_key), 3_000_000)],
    refund_at(),
  )
}

test seal_draw_close_with_tickets_outstanding() fail {
  closes(
    counted(3),
    [f2()],
    [pay(key_address(holder_key), 13_000_000)],
    refund_at(),
  )
}

test close_unfrozen() fail {
  closes(
    counted(3),
    [refunded(t2())],
    [pay(key_address(holder_key), 3_000_000)],
    refund_at(),
  )
}

test close_before_refund_at() fail {
  closes(
    counted(3),
    [refunded(f2())],
    [pay(key_address(holder_key), 3_000_000)],
    refund_at() - 1,
  )
}

fn reclaim_tx(pot: Pot, lovelace: Int, paid: Int, signers) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(pot_ref(), pot_out(pot, lovelace)), fee()],
    outputs: [pay(key_address(creator_key), paid)],
    mint: assets.from_asset(p, draw(), -1),
    extra_signatories: signers,
  }
}

test reclaim_after_every_node_closed() {
  ok(
    Reclaim(pot_ref()),
    reclaim_tx(
      Pot { ..counted(3), closed: 3 },
      11_000_000,
      11_000_000,
      [creator_key],
    ),
  )
}

test reclaim_after_claim_and_sweeps() {
  ok(
    Reclaim(pot_ref()),
    reclaim_tx(claimed_pot(3, 3), 8_000_000, 8_000_000, [creator_key]),
  )
}

test reclaim_with_a_node_left() fail {
  ok(
    Reclaim(pot_ref()),
    reclaim_tx(
      Pot { ..counted(3), closed: 2 },
      11_000_000,
      11_000_000,
      [creator_key],
    ),
  )
}

test reclaim_before_the_count() fail {
  ok(
    Reclaim(pot_ref()),
    reclaim_tx(pot0(), 11_000_000, 11_000_000, [creator_key]),
  )
}

test reclaim_unclaimed_prize() fail {
  ok(
    Reclaim(pot_ref()),
    reclaim_tx(
      Pot { ..settled_pot(), closed: 1 },
      11_000_000,
      11_000_000,
      [creator_key],
    ),
  )
}

test reclaim_not_signed() fail {
  ok(
    Reclaim(pot_ref()),
    reclaim_tx(Pot { ..counted(1), closed: 1 }, 11_000_000, 11_000_000, []),
  )
}

fn discard_tx(lo: Int, pot: Pot) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(
        verify_ref(),
        at_script(verify_deposit, vname(), vstate(DiscCheck(0, 0))),
      ),
      fee(),
    ],
    reference_inputs: [input(pot_ref(), pot_out(pot, 11_000_000))],
    outputs: [pay(key_address(starter_key), verify_deposit)],
    mint: assets.from_asset(p, vname(), -1),
    validity_range: from(lo),
  }
}

test discard_after_refund_at() {
  ok(Discard(verify_ref()), discard_tx(refund_at(), pot0()))
}

test discard_obsolete_after_settlement() {
  ok(Discard(verify_ref()), discard_tx(seal_end() + 1_000, settled_pot()))
}

test discard_while_still_open() fail {
  ok(Discard(verify_ref()), discard_tx(seal_end() + 1_000, pot0()))
}

fn burn_tx(pot: Pot) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(receipt_ref(), receipt_at(holder_key, 1)), fee()],
    reference_inputs: [input(pot_ref(), pot_out(pot, 8_000_000))],
    outputs: [pay(key_address(holder_key), 3_000_000)],
    mint: assets.from_asset(p, receipt_name(draw(), 1, 1), -1),
    extra_signatories: [holder_key],
  }
}

test burn_losing_after_claim() {
  ok(
    BurnLosing(receipt_ref(), receipt_name(draw(), 1, 1)),
    burn_tx(claimed_pot(1, 0)),
  )
}

test burn_losing_before_claim() fail {
  ok(
    BurnLosing(receipt_ref(), receipt_name(draw(), 1, 1)),
    burn_tx(settled_pot()),
  )
}

// ---------- Encodings ----------

test names_are_distinct_lengths() {
  and {
    bytearray.length(draw()) == 24,
    bytearray.length(node_name(draw(), 1)) == 26,
    bytearray.length(vname()) == 28,
    bytearray.length(receipt_name(draw(), 1, 7)) == 32,
  }
}

// ---------- Verification steps: draw side and verifier ----------

fn vref() -> OutputReference {
  ref(3, 0)
}

fn encode_step() -> Step {
  let none: List<Int> = []
  Step { output_index: 0, n: 0, hints: none }
}

/// A step that moves the Verify state from `old` to `new`, valid from `lo`,
/// with the verifier's zero withdrawal when `withdraw` is set.
fn step_tx(old: Verify, new: Verify, lo: Int, withdraw: Bool) -> Transaction {
  let action: Data = Progress(encode_step())
  Transaction {
    ..placeholder,
    inputs: [input(vref(), at_script(verify_deposit, vname(), old)), fee()],
    reference_inputs: [input(ref(2, 0), pot_out(pot0(), 11_000_000))],
    outputs: [at_script(verify_deposit, vname(), new)],
    withdrawals: if withdraw {
      [Pair(Script(verifier_hash), 0)]
    } else {
      []
    },
    redeemers: [Pair(Spend(vref()), action)],
    validity_range: range(lo, lo + 120_000),
  }
}

fn encoded() -> Verify {
  vstate(DiscCheck(0, 0))
}

test step_ok() {
  let tx = step_tx(vstate(Encode), encoded(), seal_end(), True)
  spend_ok(Progress(encode_step()), vref(), tx) && verifier.check(tx)
}

test step_without_the_verifier() fail {
  spend_ok(
    Progress(encode_step()),
    vref(),
    step_tx(vstate(Encode), encoded(), seal_end(), False),
  )
}

test step_before_seal_end() fail {
  spend_ok(
    Progress(encode_step()),
    vref(),
    step_tx(vstate(Encode), encoded(), seal_end() - 1, True),
  )
}

test step_valid_past_refund_at() fail {
  spend_ok(
    Progress(encode_step()),
    vref(),
    step_tx(vstate(Encode), encoded(), refund_at() - 60_000, True),
  )
}

test step_changes_more_than_the_phase() fail {
  spend_ok(
    Progress(encode_step()),
    vref(),
    step_tx(vstate(Encode), Verify { ..encoded(), total: 4 }, seal_end(), True),
  )
}

test step_drains_the_deposit() fail {
  let tx = step_tx(vstate(Encode), encoded(), seal_end(), True)
  spend_ok(
    Progress(encode_step()),
    vref(),
    Transaction {
      ..tx,
      outputs: [at_script(verify_deposit - 1, vname(), encoded())],
    },
  )
}

test step_with_a_mint() fail {
  let tx = step_tx(vstate(Encode), encoded(), seal_end(), True)
  spend_ok(
    Progress(encode_step()),
    vref(),
    Transaction { ..tx, mint: assets.from_asset(p, vname(), 1) },
  )
}

test verifier_rejects_a_skipped_phase() fail {
  verifier.check(
    step_tx(vstate(Encode), vstate(EllCheck(0, 0)), seal_end(), True),
  )
}

test verifier_rejects_another_encoding() fail {
  let old = Verify { ..vstate(Encode), y_ser: bqfc(Form { a: 3, b: 1 }) }
  verifier.check(
    step_tx(old, Verify { ..old, phase: DiscCheck(0, 0) }, seal_end(), True),
  )
}

test verifier_rejects_a_step_after_done() fail {
  verifier.check(step_tx(vstate(Done), vstate(Done), seal_end(), True))
}

test verifier_ignores_other_redeemers() {
  let tx = step_tx(vstate(Encode), encoded(), seal_end(), True)
  let cancel: Data = Cancel
  verifier.check(Transaction { ..tx, redeemers: [Pair(Spend(vref()), cancel)] })
}
