//// Handler tests for the Steel Draw pilot (lib/steel_draw/draw.ak and
//// lib/steel_draw/factory.ak). Each negative case changes one thing in a
//// passing transaction. The VDF arithmetic itself is covered by
//// lotbill2/classgroup.test and the devnet replays; here Verify states use a
//// toy form and the Done phase where settlement is tested.

use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum}
use lotbill/fixtures.{from, key_address, range, ref}
use lotbill2/encoding2.{Form, ser_form}
use protocol_settings.{Params, ProtocolSettings}
use steel_draw/draw.{
  BurnLosing, Begin, Cancel, Claim, Claimed, Close, Config, Contribute, Create,
  Delegate, DiscCheck, Discard, Done, FactoryState, Fill, Merge, Node, Open,
  Order, Pot, Reclaim, Refund, Settle, Settled, Sweep, Terms, Verify,
  factory_token, mint_handler, preset_terms, spend_handler, verify_deposit,
}
use steel_draw/encoding.{
  acc0, draw_id_of, fill_acc, node_digest, node_name, receipt_name, seal_acc,
  transcript_root, verify_name, winner_index,
}
use steel_draw/factory.{admit, bootstrap}

const p = #"abababababababababababababababababababababababababababab"

const fac = #"fafafafafafafafafafafafafafafafafafafafafafafafafafafafa"

const settings_policy = #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

const settings_name = #"73657474696e6773"

const magic = 1

const first = 1_800_000_000_000

const creator_key = #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"

const owner_key = #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

const holder_key = #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

const starter_key = #"5151515151515151515151515151515151515151515151515151515151"

const other_key = #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

fn cfg() -> Config {
  Config { factory: fac, settings_policy, settings_name, magic }
}

fn script() -> Address {
  Address { payment_credential: Script(p), stake_credential: None }
}

fn factory_address() -> Address {
  Address { payment_credential: Script(fac), stake_credential: None }
}

fn seed_ref() -> OutputReference {
  ref(1, 0)
}

fn draw() -> ByteArray {
  draw_id_of(seed_ref())
}

fn terms() -> Terms {
  preset_terms(draw(), key_address(creator_key), first + 900_000)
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
  spend_handler(action, r, tx)
}

// ---------- Settings and factory ----------

fn params(paused: Bool) -> Params {
  Params {
    pause_new_draws: paused,
    min_sale_ms: 60_000,
    max_sale_ms: 2_592_000_000,
    min_ticket_price: 2_000_000,
  }
}

fn settings_ref(paused: Bool) -> Input {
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
          current: ProtocolSettings { params: params(paused) },
          next: None,
          next_apply: None,
        },
      ),
      reference_script: None,
    },
  )
}

fn factory_state(remaining: Int) -> FactoryState {
  FactoryState {
    draw_policy: p,
    preset: 1,
    remaining,
    admissions_end: first + 604_800_000,
  }
}

fn factory_out(state: FactoryState) -> Output {
  Output {
    address: factory_address(),
    value: assets.from_lovelace(2_000_000) |> assets.add(fac, factory_token, 1),
    datum: InlineDatum(state),
    reference_script: None,
  }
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
    outputs: [factory_out(factory_state(8)), pay(key_address(other_key), 7_000_000)],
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

test factory_bootstrap_capacity_nine() fail {
  bootstrap(
    boot_ref(),
    fac,
    Transaction {
      ..boot_tx(),
      outputs: [factory_out(factory_state(9)), pay(key_address(other_key), 7_000_000)],
    },
  )
}

test factory_bootstrap_longer_admissions() fail {
  bootstrap(
    boot_ref(),
    fac,
    Transaction {
      ..boot_tx(),
      outputs: [
        factory_out(
          FactoryState { ..factory_state(8), admissions_end: first + 604_800_001 },
        ),
      ],
    },
  )
}

test factory_bootstrap_token_elsewhere() fail {
  let o = factory_out(factory_state(8))
  bootstrap(
    boot_ref(),
    fac,
    Transaction {
      ..boot_tx(),
      outputs: [Output { ..o, address: key_address(other_key) }],
    },
  )
}

test factory_bootstrap_extra_asset() fail {
  let o = factory_out(factory_state(8))
  bootstrap(
    boot_ref(),
    fac,
    Transaction {
      ..boot_tx(),
      outputs: [Output { ..o, value: assets.add(o.value, #"0101", #"", 1) }],
    },
  )
}

// ---------- Create (factory admission + draw mint) ----------

fn pot0() -> Pot {
  Pot { terms: terms(), status: Open, node_live: True }
}

fn node(sold: Int, refunded: Int, acc: ByteArray, contributions: Int, frozen) -> Node {
  Node { terms: terms(), sold, refunded, acc, contributions, frozen }
}

fn node0() -> Node {
  node(0, 0, acc0(magic, p, draw()), 0, None)
}

fn pot_out(pot: Pot, lovelace: Int) -> Output {
  at_script(lovelace, draw(), pot)
}

fn node_out(n: Node) -> Output {
  at_script(3_000_000 + ( n.sold - n.refunded ) * 5_000_000, node_name(draw()), n)
}

fn create_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(seed_ref(), pay(key_address(creator_key), 30_000_000)),
      input(factory_ref(), factory_out(factory_state(8))),
    ],
    reference_inputs: [settings_ref(False)],
    outputs: [
      pot_out(pot0(), 11_000_000),
      node_out(node0()),
      factory_out(factory_state(7)),
      pay(key_address(creator_key), 15_000_000),
    ],
    mint: assets.from_asset(p, draw(), 1) |> assets.add(p, node_name(draw()), 1),
    extra_signatories: [creator_key],
    validity_range: range(first, first + 180_000),
  }
}

fn create_action() {
  Create(terms(), seed_ref(), factory_ref())
}

test steel_draw_create_ok() {
  ok(create_action(), create_tx())
}

test create_factory_admits() {
  admit(factory_out(factory_state(8)), fac, create_tx())
}

test create_factory_last_admission() {
  let tx =
    Transaction {
      ..create_tx(),
      inputs: [
        input(seed_ref(), pay(key_address(creator_key), 30_000_000)),
        input(factory_ref(), factory_out(factory_state(1))),
      ],
      outputs: [
        pot_out(pot0(), 11_000_000),
        node_out(node0()),
        factory_out(factory_state(0)),
      ],
    }
  admit(factory_out(factory_state(1)), fac, tx)
}

test create_factory_exhausted() fail {
  let tx =
    Transaction {
      ..create_tx(),
      outputs: [
        pot_out(pot0(), 11_000_000),
        node_out(node0()),
        factory_out(factory_state(-1)),
      ],
    }
  admit(factory_out(factory_state(0)), fac, tx)
}

test create_factory_not_decremented() fail {
  let tx =
    Transaction {
      ..create_tx(),
      outputs: [
        pot_out(pot0(), 11_000_000),
        node_out(node0()),
        factory_out(factory_state(8)),
      ],
    }
  admit(factory_out(factory_state(8)), fac, tx)
}

test create_factory_counter_reset() fail {
  let tx =
    Transaction {
      ..create_tx(),
      outputs: [
        pot_out(pot0(), 11_000_000),
        node_out(node0()),
        factory_out(factory_state(8)),
      ],
    }
  admit(factory_out(factory_state(3)), fac, tx)
}

test create_factory_after_admissions_end() fail {
  admit(
    factory_out(factory_state(8)),
    fac,
    Transaction {
      ..create_tx(),
      validity_range: range(first + 604_800_000, first + 604_900_000),
    },
  )
}

test create_factory_without_draw_mint() fail {
  admit(
    factory_out(factory_state(8)),
    fac,
    Transaction { ..create_tx(), mint: assets.zero },
  )
}

test create_factory_value_drained() fail {
  let o = factory_out(factory_state(7))
  admit(
    factory_out(factory_state(8)),
    fac,
    Transaction {
      ..create_tx(),
      outputs: [
        pot_out(pot0(), 11_000_000),
        node_out(node0()),
        Output { ..o, value: assets.add(o.value, #"", #"", -1_000_000) },
      ],
    },
  )
}

test factory_not_spent_by_a_fill() fail {
  let fill = fill_tx(node0(), order(), 8_000_000)
  admit(
    factory_out(factory_state(8)),
    fac,
    Transaction {
      ..fill,
      inputs: [input(factory_ref(), factory_out(factory_state(8))), ..fill.inputs],
      outputs: list.concat(fill.outputs, [factory_out(factory_state(7))]),
      validity_range: range(first, first + 180_000),
    },
  )
}

test factory_not_spent_by_a_burn() fail {
  admit(
    factory_out(factory_state(8)),
    fac,
    Transaction {
      ..create_tx(),
      mint: assets.from_asset(p, draw(), -1)
        |> assets.add(p, node_name(draw()), -1),
    },
  )
}

test factory_not_spent_with_two_draws() fail {
  let other = draw_id_of(ref(1, 1))
  admit(
    factory_out(factory_state(8)),
    fac,
    Transaction {
      ..create_tx(),
      mint: assets.add(create_tx().mint, p, other, 1)
        |> assets.add(p, node_name(other), 1),
    },
  )
}

test create_paused() fail {
  ok(
    create_action(),
    Transaction { ..create_tx(), reference_inputs: [settings_ref(True)] },
  )
}

test create_without_settings() fail {
  ok(create_action(), Transaction { ..create_tx(), reference_inputs: [] })
}

test create_factory_for_another_policy() fail {
  let other = FactoryState { ..factory_state(8), draw_policy: #"cdcd" }
  ok(
    create_action(),
    Transaction {
      ..create_tx(),
      inputs: [
        input(seed_ref(), pay(key_address(creator_key), 30_000_000)),
        input(factory_ref(), factory_out(other)),
      ],
    },
  )
}

test create_counterfeit_factory() fail {
  let o = factory_out(factory_state(8))
  ok(
    create_action(),
    Transaction {
      ..create_tx(),
      inputs: [
        input(seed_ref(), pay(key_address(creator_key), 30_000_000)),
        input(
          factory_ref(),
          Output { ..o, value: assets.from_lovelace(2_000_000) },
        ),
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
      inputs: [
        input(seed_ref(), pay(key_address(other_key), 30_000_000)),
        input(factory_ref(), factory_out(factory_state(8))),
      ],
    },
  )
}

test create_draw_id_of_another_seed() fail {
  let t = Terms { ..terms(), draw_id: draw_id_of(ref(1, 1)) }
  ok(Create(t, seed_ref(), factory_ref()), create_tx())
}

test create_close_sixteen_minutes() fail {
  let t = preset_terms(draw(), key_address(creator_key), first + 960_000)
  ok(Create(t, seed_ref(), factory_ref()), create_tx())
}

test create_other_price() fail {
  let t = Terms { ..terms(), price: 6_000_000 }
  ok(Create(t, seed_ref(), factory_ref()), create_tx())
}

test create_capacity_nine() fail {
  let t = Terms { ..terms(), max_issued: 9 }
  ok(Create(t, seed_ref(), factory_ref()), create_tx())
}

test create_extra_mint() fail {
  ok(
    create_action(),
    Transaction {
      ..create_tx(),
      mint: assets.add(create_tx().mint, p, receipt_name(draw(), 0), 1),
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
  ok(
    create_action(),
    Transaction { ..create_tx(), validity_range: range(first, close() + 1) },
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
  let name = receipt_name(draw(), n.sold)
  let next =
    Node { ..n, sold: n.sold + 1, acc: fill_acc(n.acc, name, order_ref()) }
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
  Fill(node_ref(), order_ref())
}

test fill_first_ticket() {
  ok(fill_action(), fill_tx(node0(), order(), 8_000_000))
}

test fill_eighth_ticket() {
  ok(fill_action(), fill_tx(node(7, 0, #"aa", 0, None), order(), 8_000_000))
}

test fill_ninth_ticket() fail {
  ok(fill_action(), fill_tx(node(8, 0, #"aa", 0, None), order(), 8_000_000))
}

test fill_order_spend_delegates() {
  spend_ok(Delegate, order_ref(), fill_tx(node0(), order(), 8_000_000))
}

test fill_valid_at_close() fail {
  ok(
    fill_action(),
    Transaction {
      ..fill_tx(node0(), order(), 8_000_000),
      validity_range: range(first + 60_000, close() + 1),
    },
  )
}

test fill_underfunded_order() fail {
  ok(fill_action(), fill_tx(node0(), order(), 7_999_999))
}

test fill_overfunded_order() fail {
  ok(fill_action(), fill_tx(node0(), order(), 8_000_001))
}

test fill_order_of_another_draw() fail {
  ok(
    fill_action(),
    fill_tx(node0(), Order { ..order(), draw_id: draw_id_of(ref(1, 1)) }, 8_000_000),
  )
}

test fill_receipt_to_another_holder() fail {
  let tx = fill_tx(node0(), order(), 8_000_000)
  expect [n, r, ..rest] = tx.outputs
  ok(fill_action(), Transaction { ..tx, outputs: [n, Output { ..r, address: key_address(other_key) }, ..rest] })
}

test fill_receipt_ada_short() fail {
  let tx = fill_tx(node0(), order(), 8_000_000)
  expect [n, r, ..rest] = tx.outputs
  ok(
    fill_action(),
    Transaction {
      ..tx,
      outputs: [n, Output { ..r, value: assets.add(r.value, #"", #"", -1) }, ..rest],
    },
  )
}

test fill_wrong_accumulator() fail {
  let tx = fill_tx(node0(), order(), 8_000_000)
  let n = node0()
  let bad = Node { ..n, sold: 1, acc: #"00" }
  ok(fill_action(), Transaction { ..tx, outputs: [node_out(bad), ..list.drop(tx.outputs, 1)] })
}

test fill_frozen_node() fail {
  ok(fill_action(), fill_tx(node(0, 0, #"aa", 0, Some(#"bb")), order(), 8_000_000))
}

test fill_two_receipts() fail {
  let tx = fill_tx(node0(), order(), 8_000_000)
  ok(fill_action(), Transaction { ..tx, mint: assets.from_asset(p, receipt_name(draw(), 0), 2) })
}

test fill_order_with_a_token() fail {
  let o = order_out(order(), 8_000_000)
  let tx = fill_tx(node0(), order(), 8_000_000)
  ok(
    fill_action(),
    Transaction {
      ..tx,
      inputs: [
        input(node_ref(), node_out(node0())),
        input(order_ref(), Output { ..o, value: assets.add(o.value, #"0101", #"", 1) }),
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

test steel_draw_cancel_ok() {
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(order_out(order(), 8_000_000), key_address(owner_key), 8_000_000, [owner_key]),
  )
}

test cancel_after_close_and_any_draw_state() {
  spend_ok(
    Cancel,
    order_ref(),
    Transaction {
      ..cancel_tx(order_out(order(), 8_000_000), key_address(owner_key), 8_000_000, [owner_key]),
      validity_range: from(refund_at() + 1),
    },
  )
}

test cancel_malformed_value_still_returns() {
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(order_out(order(), 9_500_000), key_address(owner_key), 9_500_000, [owner_key]),
  )
}

test cancel_unsigned() fail {
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(order_out(order(), 8_000_000), key_address(owner_key), 8_000_000, [holder_key]),
  )
}

test cancel_to_holder() fail {
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(order_out(order(), 8_000_000), key_address(holder_key), 8_000_000, [owner_key]),
  )
}

test cancel_short() fail {
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(order_out(order(), 8_000_000), key_address(owner_key), 7_999_999, [owner_key]),
  )
}

test cancel_never_spends_a_node() fail {
  let n = node_out(node0())
  spend_ok(
    Cancel,
    order_ref(),
    cancel_tx(Output { ..n, datum: InlineDatum(order()) }, key_address(owner_key), 3_000_000, [owner_key]),
  )
}

// ---------- Contributions and merge ----------

const nonce = #"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

fn sold3() -> Node {
  node(3, 0, #"a3a3", 0, None)
}

fn contribute_tx(n: Node, lo: Int, hi: Int, k: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(node_ref(), node_out(n)), fee()],
    outputs: [
      node_out(Node { ..n, acc: seal_acc(n.acc, k), contributions: n.contributions + 1 }),
      pay(key_address(other_key), 49_000_000),
    ],
    validity_range: range(lo, hi),
  }
}

test contribute_at_close() {
  spend_ok(Contribute(nonce), node_ref(), contribute_tx(sold3(), close(), close() + 60_000, nonce))
}

test contribute_second() {
  let n = Node { ..sold3(), contributions: 1 }
  spend_ok(Contribute(nonce), node_ref(), contribute_tx(n, close() + 1_000, seal_end(), nonce))
}

test contribute_zero_sales() {
  spend_ok(Contribute(nonce), node_ref(), contribute_tx(node0(), close(), seal_end(), nonce))
}

test contribute_before_close() fail {
  spend_ok(Contribute(nonce), node_ref(), contribute_tx(sold3(), close() - 1_000, seal_end(), nonce))
}

test contribute_valid_past_seal_end() fail {
  spend_ok(Contribute(nonce), node_ref(), contribute_tx(sold3(), close(), seal_end() + 1, nonce))
}

test contribute_short_nonce() fail {
  let k = bytearray.drop(nonce, 1)
  spend_ok(Contribute(k), node_ref(), contribute_tx(sold3(), close(), seal_end(), k))
}

test contribute_count_unchanged() fail {
  let n = sold3()
  let tx = contribute_tx(n, close(), seal_end(), nonce)
  spend_ok(
    Contribute(nonce),
    node_ref(),
    Transaction {
      ..tx,
      outputs: [node_out(Node { ..n, acc: seal_acc(n.acc, nonce) }), ..list.drop(tx.outputs, 1)],
    },
  )
}

test contribute_after_freeze() fail {
  let n = Node { ..sold3(), frozen: Some(#"bb") }
  spend_ok(Contribute(nonce), node_ref(), contribute_tx(n, close(), seal_end(), nonce))
}

test contribute_with_a_mint() fail {
  spend_ok(
    Contribute(nonce),
    node_ref(),
    Transaction {
      ..contribute_tx(sold3(), close(), seal_end(), nonce),
      mint: assets.from_asset(p, receipt_name(draw(), 3), 1),
    },
  )
}

fn merge_tx(n: Node, lo: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(node_ref(), node_out(n)), fee()],
    outputs: [
      node_out(Node { ..n, frozen: Some(node_digest(n.acc, n.sold, n.contributions)) }),
    ],
    validity_range: from(lo),
  }
}

test merge_at_seal_end() {
  spend_ok(Merge, node_ref(), merge_tx(sold3(), seal_end()))
}

test merge_before_seal_end() fail {
  spend_ok(Merge, node_ref(), merge_tx(sold3(), seal_end() - 1))
}

test merge_twice() fail {
  spend_ok(Merge, node_ref(), merge_tx(Node { ..sold3(), frozen: Some(#"bb") }, seal_end()))
}

// ---------- Verification, settlement, sweep, claim ----------

fn frozen3() -> Node {
  let n = sold3()
  Node { ..n, frozen: Some(node_digest(n.acc, 3, 0)) }
}

fn root3() -> ByteArray {
  transcript_root(magic, p, draw(), node_digest(#"a3a3", 3, 0), 3)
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
    outputs: [at_script(verify_deposit, vname(), v), pay(key_address(starter_key), 7_000_000)],
    mint: assets.from_asset(p, vname(), 1),
    validity_range: range(lo, lo + 120_000),
  }
}

test steel_draw_begin_ok() {
  ok(Begin(vstate(DiscCheck(0, 0)), anchor()), begin_tx(vstate(DiscCheck(0, 0)), seal_end()))
}

test begin_before_seal_end() fail {
  ok(Begin(vstate(DiscCheck(0, 0)), anchor()), begin_tx(vstate(DiscCheck(0, 0)), seal_end() - 1))
}

test begin_valid_past_refund_at() fail {
  ok(
    Begin(vstate(DiscCheck(0, 0)), anchor()),
    begin_tx(vstate(DiscCheck(0, 0)), refund_at() - 60_000),
  )
}

test steel_draw_begin_wrong_root() fail {
  let v = Verify { ..vstate(DiscCheck(0, 0)), root: #"00" }
  ok(Begin(v, anchor()), begin_tx(v, seal_end()))
}

test begin_root_of_another_magic() fail {
  let v =
    Verify {
      ..vstate(DiscCheck(0, 0)),
      root: transcript_root(42, p, draw(), node_digest(#"a3a3", 3, 0), 3),
    }
  ok(Begin(v, anchor()), begin_tx(v, seal_end()))
}

test begin_unfrozen_node() fail {
  let v = vstate(DiscCheck(0, 0))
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
  let z = Node { ..n, frozen: Some(node_digest(n.acc, 0, 0)) }
  let v =
    Verify {
      ..vstate(DiscCheck(0, 0)),
      total: 0,
      root: transcript_root(magic, p, draw(), node_digest(n.acc, 0, 0), 0),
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
  winner_index(root3(), y, 3)
}

fn settled() {
  Settled(winner(), 3, root3(), ser_form(y))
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
      pot_out(Pot { ..pot0(), status: status }, 11_000_000),
      pay(key_address(starter_key), verify_deposit),
    ],
    mint: assets.from_asset(p, vname(), -1),
    validity_range: range(seal_end() + 600_000, seal_end() + 720_000),
  }
}

test steel_draw_settle_ok() {
  ok(Settle(pot_ref(), verify_ref()), settle_tx(vstate(Done), settled()))
}

test settle_not_done() fail {
  ok(Settle(pot_ref(), verify_ref()), settle_tx(vstate(DiscCheck(0, 0)), settled()))
}

test settle_other_winner() fail {
  ok(
    Settle(pot_ref(), verify_ref()),
    settle_tx(vstate(Done), Settled((winner() + 1) % 3, 3, root3(), ser_form(y))),
  )
}

test settle_deposit_to_another() fail {
  let tx = settle_tx(vstate(Done), settled())
  ok(
    Settle(pot_ref(), verify_ref()),
    Transaction {
      ..tx,
      outputs: [pot_out(Pot { ..pot0(), status: settled() }, 11_000_000), pay(key_address(other_key), verify_deposit)],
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

fn settled_pot(live: Bool) -> Pot {
  Pot { ..pot0(), status: settled(), node_live: live }
}

fn sweep_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(pot_ref(), pot_out(settled_pot(True), 11_000_000)),
      input(node_ref(), node_out(frozen3())),
      fee(),
    ],
    outputs: [
      pot_out(settled_pot(False), 26_000_000),
      pay(key_address(creator_key), 3_000_000),
    ],
    mint: assets.from_asset(p, node_name(draw()), -1),
    validity_range: from(refund_at() + 1),
  }
}

test sweep_ok_even_after_refund_at() {
  ok(Sweep(pot_ref(), node_ref()), sweep_tx())
}

test steel_draw_sweep_open_pot() fail {
  let tx = sweep_tx()
  ok(
    Sweep(pot_ref(), node_ref()),
    Transaction {
      ..tx,
      inputs: [input(pot_ref(), pot_out(pot0(), 11_000_000)), ..list.drop(tx.inputs, 1)],
    },
  )
}

test sweep_proceeds_short() fail {
  let tx = sweep_tx()
  ok(
    Sweep(pot_ref(), node_ref()),
    Transaction {
      ..tx,
      outputs: [pot_out(settled_pot(False), 25_999_999), pay(key_address(creator_key), 3_000_001)],
    },
  )
}

fn receipt_ref() -> OutputReference {
  ref(11, 1)
}

fn receipt_at(owner: ByteArray, index: Int) -> Output {
  Output {
    address: key_address(owner),
    value: assets.from_lovelace(3_000_000)
      |> assets.add(p, receipt_name(draw(), index), 1),
    datum: NoDatum,
    reference_script: None,
  }
}

fn claim_tx(owner: ByteArray, index: Int, pot: Pot) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(pot_ref(), pot_out(pot, 26_000_000)),
      input(receipt_ref(), receipt_at(owner, index)),
    ],
    outputs: [
      pot_out(Pot { ..pot, status: Claimed(key_address(owner), 3) }, 8_000_000),
      pay(key_address(owner), 18_000_000),
    ],
    mint: assets.from_asset(p, receipt_name(draw(), index), -1),
    extra_signatories: [owner],
  }
}

test claim_by_current_holder() {
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), winner())),
    claim_tx(other_key, winner(), settled_pot(False)),
  )
}

test claim_losing_receipt() fail {
  let losing = ( winner() + 1 ) % 3
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), losing)),
    claim_tx(holder_key, losing, settled_pot(False)),
  )
}

test steel_draw_claim_before_sweep() fail {
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), winner())),
    claim_tx(holder_key, winner(), settled_pot(True)),
  )
}

test claim_not_signed() fail {
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), winner())),
    Transaction { ..claim_tx(holder_key, winner(), settled_pot(False)), extra_signatories: [other_key] },
  )
}

test claim_prize_short() fail {
  let tx = claim_tx(holder_key, winner(), settled_pot(False))
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), winner())),
    Transaction {
      ..tx,
      outputs: [
        pot_out(Pot { ..settled_pot(False), status: Claimed(key_address(holder_key), 3) }, 8_000_000),
        pay(key_address(holder_key), 17_999_999),
      ],
    },
  )
}

// ---------- Timeout path: refund, close, reclaim; discard ----------

fn refund_tx(n: Node, pot: Pot, lo: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(node_ref(), node_out(n)), input(receipt_ref(), receipt_at(holder_key, 1))],
    reference_inputs: [input(pot_ref(), pot_out(pot, 11_000_000))],
    outputs: [node_out(Node { ..n, refunded: n.refunded + 1 }), pay(key_address(holder_key), 5_000_000)],
    mint: assets.from_asset(p, receipt_name(draw(), 1), -1),
    extra_signatories: [holder_key],
    validity_range: from(lo),
  }
}

test refund_at_deadline() {
  ok(Refund(node_ref(), receipt_ref(), receipt_name(draw(), 1)), refund_tx(frozen3(), pot0(), refund_at()))
}

test refund_unfrozen_node() {
  ok(Refund(node_ref(), receipt_ref(), receipt_name(draw(), 1)), refund_tx(sold3(), pot0(), refund_at()))
}

test steel_draw_refund_one_ms_early() fail {
  ok(Refund(node_ref(), receipt_ref(), receipt_name(draw(), 1)), refund_tx(frozen3(), pot0(), refund_at() - 1))
}

test refund_after_settlement() fail {
  ok(
    Refund(node_ref(), receipt_ref(), receipt_name(draw(), 1)),
    refund_tx(frozen3(), settled_pot(True), refund_at()),
  )
}

test refund_receipt_not_issued() fail {
  let tx = refund_tx(frozen3(), pot0(), refund_at())
  ok(
    Refund(node_ref(), receipt_ref(), receipt_name(draw(), 5)),
    Transaction {
      ..tx,
      inputs: [input(node_ref(), node_out(frozen3())), input(receipt_ref(), receipt_at(holder_key, 5))],
      mint: assets.from_asset(p, receipt_name(draw(), 5), -1),
    },
  )
}

test refund_paid_short() fail {
  let tx = refund_tx(frozen3(), pot0(), refund_at())
  let n = frozen3()
  ok(
    Refund(node_ref(), receipt_ref(), receipt_name(draw(), 1)),
    Transaction {
      ..tx,
      outputs: [node_out(Node { ..n, refunded: 1 }), pay(key_address(holder_key), 4_999_999)],
    },
  )
}

fn close_tx(n: Node, lo: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(pot_ref(), pot_out(pot0(), 11_000_000)), input(node_ref(), node_out(n)), fee()],
    outputs: [
      pot_out(Pot { ..pot0(), node_live: False }, 11_000_000),
      pay(key_address(creator_key), 3_000_000),
    ],
    mint: assets.from_asset(p, node_name(draw()), -1),
    validity_range: from(lo),
  }
}

test close_all_refunded() {
  ok(Close(pot_ref(), node_ref()), close_tx(Node { ..frozen3(), refunded: 3 }, refund_at()))
}

test close_zero_sales() {
  ok(Close(pot_ref(), node_ref()), close_tx(node0(), refund_at()))
}

test steel_draw_close_with_tickets_outstanding() fail {
  ok(Close(pot_ref(), node_ref()), close_tx(Node { ..frozen3(), refunded: 2 }, refund_at()))
}

test close_before_refund_at() fail {
  ok(Close(pot_ref(), node_ref()), close_tx(node0(), refund_at() - 1))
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

test reclaim_after_close() {
  ok(Reclaim(pot_ref()), reclaim_tx(Pot { ..pot0(), node_live: False }, 11_000_000, 11_000_000, [creator_key]))
}

test reclaim_after_claim() {
  let pot = Pot { ..pot0(), status: Claimed(key_address(holder_key), 3), node_live: False }
  ok(Reclaim(pot_ref()), reclaim_tx(pot, 8_000_000, 8_000_000, [creator_key]))
}

test reclaim_unclaimed_prize() fail {
  ok(Reclaim(pot_ref()), reclaim_tx(settled_pot(False), 26_000_000, 8_000_000, [creator_key]))
}

test reclaim_node_still_live() fail {
  ok(Reclaim(pot_ref()), reclaim_tx(pot0(), 11_000_000, 11_000_000, [creator_key]))
}

test reclaim_not_signed() fail {
  ok(Reclaim(pot_ref()), reclaim_tx(Pot { ..pot0(), node_live: False }, 11_000_000, 11_000_000, []))
}

fn discard_tx(lo: Int, pot: Pot) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(verify_ref(), at_script(verify_deposit, vname(), vstate(DiscCheck(0, 0)))), fee()],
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
  ok(Discard(verify_ref()), discard_tx(seal_end() + 1_000, settled_pot(True)))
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
    mint: assets.from_asset(p, receipt_name(draw(), 1), -1),
    extra_signatories: [holder_key],
  }
}

test burn_losing_after_claim() {
  ok(
    BurnLosing(receipt_ref(), receipt_name(draw(), 1)),
    burn_tx(Pot { ..pot0(), status: Claimed(key_address(other_key), 3), node_live: False }),
  )
}

test burn_losing_before_claim() fail {
  ok(BurnLosing(receipt_ref(), receipt_name(draw(), 1)), burn_tx(settled_pot(False)))
}

// ---------- Encodings ----------

test names_are_distinct_lengths() {
  and {
    bytearray.length(draw()) == 24,
    bytearray.length(node_name(draw())) == 26,
    bytearray.length(vname()) == 28,
    bytearray.length(receipt_name(draw(), 7)) == 32,
  }
}
