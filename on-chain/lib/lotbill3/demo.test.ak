//// Handler tests for the closed-demo validator (lib/lotbill3/demo.ak) and its
//// one-shot gate (lib/lotbill3/gate.ak). The first part is the settle
//// validator's suite adapted to the demo identity (buyer set in the terms,
//// parameters instead of constants, reserves for at most one split); the
//// second part tests what the demo adds.
//// Transactions are built the way the replay builds them; each negative case
//// changes one thing. The proof arithmetic itself (candidate witnesses, signed
//// exponent chunks) is exercised by lotbill2/classgroup.test and by the
//// devnet replay's ledger positives and dry-evaluated negatives.

use aiken/primitive/bytearray
use aiken/collection/list
use cardano/address.{Address, Script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use lotbill/encoding.{draw_id_of}
use lotbill/fixtures.{from, key_address, range, ref}
use lotbill2/encoding2.{
  Form, acc0, node_digest, node_name, receipt_name, ser_form, transcript_root,
}
use lotbill3/demo.{
  Begin, Buy, Cancel, Claim, Claimed, Close, Config, Create, Delegate, Discard,
  DiscCheck, Done, Merged, Node, Open, Order, Pot, Reclaim, Refund, Settle,
  Settled, Sweep, Terms, Verify, mint_handler, reserve, spend_handler,
  verify_deposit, verify_token,
}
use lotbill3/gate.{Fixture}
use contracts_library/settings/types.{SettingsDatum}
use lotbill2/encoding2.{fill_acc}
use protocol_settings.{Params, ProtocolSettings}

const p = #"abababababababababababababababababababababababababababab"

const gate_p = #"6767676767676767676767676767676767676767676767676767676767"

const settings_policy = #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

const settings_name = #"4c6f7442696c6c"

const magic = 42

const settle_delay = 900_000

const refund_delay = 30_000

const sale = 180_000

fn cfg() -> Config {
  Config { gate: gate_p, magic, sale, refund_delay, settle_delay }
}

const close = 1_800_000_000_000

const creator_key = #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"

const starter_key = #"5151515151515151515151515151515151515151515151515151515151"

const winner_key = #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const other_key = #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

const buyer2_key = #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

fn buyers() -> List<ByteArray> {
  [winner_key, buyer2_key]
}

fn script() -> Address {
  Address { payment_credential: Script(p), stake_credential: None }
}

fn terms() -> Terms {
  Terms {
    draw_id: draw_id_of(ref(1, 0)),
    creator: key_address(creator_key),
    price: 5_000_000,
    close,
    seed: 3_000_000,
    pot_deposit: 8_000_000,
    node_deposit: 3_000_000,
    split_reward: 2_000_000,
    iterations: 1024,
    delay: settle_delay,
    buyers: buyers(),
  }
}

fn tr() -> Int {
  close + settle_delay
}

// Tree: root sold 2 (tickets 0-1), node 2 sold 1 (ticket 2), node 3 sold 1
// (ticket 3), all merged after close. Total 4.

fn leaf(h: Int) -> Node {
  let t = terms()
  let acc = acc0(magic, p, t.draw_id, h)
  Node {
    terms: t,
    h,
    sold: 1,
    refunded: 0,
    acc,
    split: False,
    merged: Some(Merged(0, 0, 1, node_digest(h, acc, 1, None, None))),
  }
}

fn root() -> Node {
  let t = terms()
  let acc = acc0(magic, p, t.draw_id, 1)
  let l = leaf(2)
  let r = leaf(3)
  expect Some(lm) = l.merged
  expect Some(rm) = r.merged
  Node {
    terms: t,
    h: 1,
    sold: 2,
    refunded: 0,
    acc,
    split: True,
    merged: Some(
      Merged(
        1,
        1,
        3,
        node_digest(1, acc, 2, Some((lm.digest, 1)), Some((rm.digest, 1))),
      ),
    ),
  }
}

fn transcript() -> ByteArray {
  expect Some(m) = root().merged
  transcript_root(magic, p, terms().draw_id, m.digest, 4)
}

const y = Form { a: 1, b: 1 }

fn anchor() -> OutputReference {
  ref(9, 0)
}

fn verify(phase) -> Verify {
  Verify {
    terms: terms(),
    root: transcript(),
    total: 4,
    y,
    proof: y,
    disc: -7,
    ell: 11,
    phase,
    anchor: anchor(),
    starter: key_address(starter_key),
  }
}

fn token_value(lovelace: Int, name: ByteArray) {
  assets.from_lovelace(lovelace) |> assets.add(p, name, 1)
}

fn at_script(lovelace: Int, name: ByteArray, datum: Data) -> Output {
  Output {
    address: script(),
    value: token_value(lovelace, name),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn pay(to: Address, lovelace: Int) -> Output {
  Output {
    address: to,
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn node_out(n: Node) -> Output {
  at_script(
    reserve(n.terms, n.h, n.split) + ( n.sold - n.refunded ) * n.terms.price,
    node_name(n.terms.draw_id, n.h),
    n,
  )
}

fn pot_out(status, nodes, closed, lovelace) -> Output {
  at_script(lovelace, terms().draw_id, Pot(terms(), status, nodes, closed))
}

fn verify_out(v: Verify) -> Output {
  at_script(verify_deposit, verify_token(p, v.terms.draw_id, v.anchor), v)
}

fn input(r: OutputReference, o: Output) -> Input {
  Input { output_reference: r, output: o }
}

fn fee() -> Input {
  input(ref(5, 0), pay(key_address(other_key), 50_000_000))
}

fn base_deposit() -> Int {
  terms().pot_deposit + terms().seed
}

fn settled() {
  Settled(2, 4, transcript(), ser_form(y), 2, 0)
}

fn tree_refs() -> List<Input> {
  [
    input(ref(3, 1), node_out(root())),
    input(ref(3, 2), node_out(leaf(2))),
    input(ref(3, 3), node_out(leaf(3))),
  ]
}

fn vname() -> ByteArray {
  verify_token(p, terms().draw_id, anchor())
}

fn ok(action, tx: Transaction) -> Bool {
  mint_handler(cfg(), action, p, tx)
}

// ---------- Verify token names ----------

test demo_verify_name_is_28_bytes_and_distinct_from_other_roles() {
  let t = terms()
  let n = vname()
  and {
    bytearray.length(n) == 28,
    bytearray.length(t.draw_id) == 24,
    bytearray.length(node_name(t.draw_id, 1)) == 26,
    bytearray.length(receipt_name(t.draw_id, 1, 0, 1)) == 32,
  }
}

test demo_verify_name_depends_on_anchor_draw_and_policy() {
  let t = terms()
  and {
    verify_token(p, t.draw_id, ref(9, 1)) != vname(),
    verify_token(p, t.draw_id, ref(8, 0)) != vname(),
    verify_token(p, draw_id_of(ref(2, 0)), anchor()) != vname(),
    verify_token(#"cdcd", t.draw_id, anchor()) != vname(),
  }
}

// ---------- Begin ----------

fn begin_tx(v: Verify) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(anchor(), pay(key_address(starter_key), 20_000_000))],
    reference_inputs: [
      input(ref(2, 0), pot_out(Open, None, 0, base_deposit())),
      ..tree_refs()
    ],
    outputs: [verify_out(v), pay(key_address(starter_key), 7_000_000)],
    mint: assets.from_asset(p, vname(), 1),
    validity_range: range(close, tr()),
  }
}

test demo_begin_ok() {
  ok(Begin(verify(DiscCheck(0, 0)), anchor()), begin_tx(verify(DiscCheck(0, 0))))
}

test demo_begin_anchor_in_datum_differs() fail {
  let v = Verify { ..verify(DiscCheck(0, 0)), anchor: ref(8, 0) }
  ok(Begin(v, anchor()), begin_tx(v))
}

test demo_begin_starter_differs_from_anchor_owner() fail {
  let v = Verify { ..verify(DiscCheck(0, 0)), starter: key_address(other_key) }
  ok(Begin(v, anchor()), begin_tx(v))
}

test demo_begin_anchor_not_spent() fail {
  let v = verify(DiscCheck(0, 0))
  ok(Begin(v, anchor()), Transaction { ..begin_tx(v), inputs: [fee()] })
}

test demo_begin_name_of_another_anchor() fail {
  let v = verify(DiscCheck(0, 0))
  let other = verify_token(p, terms().draw_id, ref(8, 0))
  let tx = begin_tx(v)
  ok(
    Begin(v, anchor()),
    Transaction {
      ..tx,
      mint: assets.from_asset(p, other, 1),
      outputs: [at_script(verify_deposit, other, v), ..list.drop(tx.outputs, 1)],
    },
  )
}

test demo_begin_two_tokens() fail {
  let v = verify(DiscCheck(0, 0))
  ok(
    Begin(v, anchor()),
    Transaction { ..begin_tx(v), mint: assets.from_asset(p, vname(), 2) },
  )
}

test demo_begin_script_anchor() fail {
  let v =
    Verify { ..verify(DiscCheck(0, 0)), starter: script() }
  ok(
    Begin(v, anchor()),
    Transaction {
      ..begin_tx(v),
      inputs: [input(anchor(), at_script(2_000_000, #"", v))],
    },
  )
}

test demo_begin_wrong_total() fail {
  let v = Verify { ..verify(DiscCheck(0, 0)), total: 3 }
  ok(Begin(v, anchor()), begin_tx(v))
}

test demo_begin_wrong_root() fail {
  let v = Verify { ..verify(DiscCheck(0, 0)), root: #"00" }
  ok(Begin(v, anchor()), begin_tx(v))
}

test demo_begin_not_at_start_phase() fail {
  let v = verify(Done)
  ok(Begin(v, anchor()), begin_tx(v))
}

test demo_begin_after_deadline() fail {
  let v = verify(DiscCheck(0, 0))
  ok(
    Begin(v, anchor()),
    Transaction { ..begin_tx(v), validity_range: range(close, tr() + 1) },
  )
}

// ---------- Settle ----------

fn settle_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(ref(2, 0), pot_out(Open, None, 0, base_deposit())),
      input(ref(7, 0), verify_out(verify(Done))),
      fee(),
    ],
    reference_inputs: [input(ref(3, 1), node_out(root()))],
    outputs: [
      pot_out(settled(), Some(3), 0, base_deposit()),
      pay(key_address(starter_key), verify_deposit),
    ],
    mint: assets.from_asset(p, vname(), -1),
    validity_range: range(close + 1, tr()),
  }
}

fn settle_with(tx: Transaction) -> Bool {
  ok(Settle(ref(2, 0), ref(7, 0)), tx)
}

test demo_settle_ok() {
  settle_with(settle_tx())
}

test demo_settle_last_millisecond_ok() {
  settle_with(Transaction { ..settle_tx(), validity_range: range(tr() - 1, tr()) })
}

test demo_settle_at_refund_deadline() fail {
  settle_with(
    Transaction { ..settle_tx(), validity_range: range(close + 1, tr() + 1) },
  )
}

test demo_settle_deposit_to_operator() fail {
  let tx = settle_tx()
  settle_with(
    Transaction {
      ..tx,
      outputs: [
        pot_out(settled(), Some(3), 0, base_deposit()),
        pay(key_address(other_key), verify_deposit),
      ],
    },
  )
}

test demo_settle_deposit_short() fail {
  settle_with(
    Transaction {
      ..settle_tx(),
      outputs: [
        pot_out(settled(), Some(3), 0, base_deposit()),
        pay(key_address(starter_key), verify_deposit - 1),
      ],
    },
  )
}

test demo_settle_unfinished_verification() fail {
  settle_with(
    Transaction {
      ..settle_tx(),
      inputs: [
        input(ref(2, 0), pot_out(Open, None, 0, base_deposit())),
        input(ref(7, 0), verify_out(verify(DiscCheck(0, 0)))),
      ],
    },
  )
}

test demo_settle_twice() fail {
  settle_with(
    Transaction {
      ..settle_tx(),
      inputs: [
        input(ref(2, 0), pot_out(settled(), Some(3), 0, base_deposit())),
        input(ref(7, 0), verify_out(verify(Done))),
      ],
    },
  )
}

test demo_settle_wrong_winner() fail {
  settle_with(
    Transaction {
      ..settle_tx(),
      outputs: [
        pot_out(Settled(3, 4, transcript(), ser_form(y), 3, 0), Some(3), 0, base_deposit()),
        pay(key_address(starter_key), verify_deposit),
      ],
    },
  )
}

test demo_settle_verify_token_of_other_anchor() fail {
  let other = verify_token(p, terms().draw_id, ref(8, 0))
  settle_with(
    Transaction {
      ..settle_tx(),
      inputs: [
        input(ref(2, 0), pot_out(Open, None, 0, base_deposit())),
        input(ref(7, 0), at_script(verify_deposit, other, verify(Done))),
      ],
      mint: assets.from_asset(p, other, -1),
    },
  )
}

test demo_settle_transcript_mismatch() fail {
  let v = Verify { ..verify(Done), total: 5 }
  settle_with(
    Transaction {
      ..settle_tx(),
      inputs: [
        input(ref(2, 0), pot_out(Open, None, 0, base_deposit())),
        input(ref(7, 0), verify_out(v)),
      ],
    },
  )
}

// ---------- Discard ----------

fn discard_tx(range_, refs: List<Input>, to: Address, amount: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(ref(7, 0), verify_out(verify(DiscCheck(0, 0)))), fee()],
    reference_inputs: refs,
    outputs: [pay(to, amount)],
    mint: assets.from_asset(p, vname(), -1),
    validity_range: range_,
  }
}

fn starter() -> Address {
  key_address(starter_key)
}

test demo_discard_after_deadline_without_pot() {
  ok(Discard(ref(7, 0)), discard_tx(from(tr()), [], starter(), verify_deposit))
}

test demo_discard_one_ms_before_deadline_without_pot() fail {
  ok(
    Discard(ref(7, 0)),
    discard_tx(from(tr() - 1), [], starter(), verify_deposit),
  )
}

test demo_discard_after_settle_with_pot() {
  ok(
    Discard(ref(7, 0)),
    discard_tx(
      range(close + 1, tr()),
      [input(ref(2, 0), pot_out(settled(), Some(3), 0, base_deposit()))],
      starter(),
      verify_deposit,
    ),
  )
}

test demo_discard_while_open() fail {
  ok(
    Discard(ref(7, 0)),
    discard_tx(
      range(close + 1, tr()),
      [input(ref(2, 0), pot_out(Open, None, 0, base_deposit()))],
      starter(),
      verify_deposit,
    ),
  )
}

test demo_discard_with_counterfeit_pot() fail {
  let fake =
    Output {
      ..pot_out(settled(), Some(3), 0, base_deposit()),
      address: key_address(other_key),
    }
  ok(
    Discard(ref(7, 0)),
    discard_tx(
      range(close + 1, tr()),
      [input(ref(2, 0), fake)],
      starter(),
      verify_deposit,
    ),
  )
}

test demo_discard_to_operator() fail {
  ok(
    Discard(ref(7, 0)),
    discard_tx(from(tr()), [], key_address(other_key), verify_deposit),
  )
}

test demo_discard_short() fail {
  ok(Discard(ref(7, 0)), discard_tx(from(tr()), [], starter(), verify_deposit - 1))
}

test demo_discard_without_burn() fail {
  ok(
    Discard(ref(7, 0)),
    Transaction {
      ..discard_tx(from(tr()), [], starter(), verify_deposit),
      mint: assets.zero,
    },
  )
}

// ---------- Sweep ----------

fn creator_reserves() -> Int {
  let t = terms()
  reserve(t, 1, True) + reserve(t, 2, False) + reserve(t, 3, False)
}

fn proceeds() -> Int {
  4 * terms().price
}

fn burn_all() {
  let d = terms().draw_id
  assets.from_asset(p, node_name(d, 1), -1)
    |> assets.add(p, node_name(d, 2), -1)
    |> assets.add(p, node_name(d, 3), -1)
}

fn sweep_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(ref(2, 0), pot_out(settled(), Some(3), 0, base_deposit())),
      ..tree_refs()
    ],
    outputs: [
      pot_out(settled(), Some(3), 3, base_deposit() + proceeds()),
      pay(terms().creator, creator_reserves()),
    ],
    mint: burn_all(),
  }
}

fn sweep_with(refs, tx) -> Bool {
  ok(Sweep(ref(2, 0), refs), tx)
}

fn all_nodes() -> List<OutputReference> {
  [ref(3, 1), ref(3, 2), ref(3, 3)]
}

test demo_sweep_ok() {
  sweep_with(all_nodes(), sweep_tx())
}

test demo_sweep_missing_node() fail {
  let tx = sweep_tx()
  sweep_with(
    [ref(3, 1), ref(3, 2)],
    Transaction {
      ..tx,
      inputs: list.take(tx.inputs, 3),
      mint: burn_all() |> assets.add(p, node_name(terms().draw_id, 3), 1),
    },
  )
}

test demo_sweep_repeated_node() fail {
  let tx = sweep_tx()
  sweep_with([ref(3, 1), ref(3, 2), ref(3, 2)], Transaction { ..tx, inputs: list.take(tx.inputs, 3) })
}

test demo_sweep_creator_takes_one_lovelace_of_proceeds() fail {
  sweep_with(
    all_nodes(),
    Transaction {
      ..sweep_tx(),
      outputs: [
        pot_out(settled(), Some(3), 3, base_deposit() + proceeds() - 1),
        pay(terms().creator, creator_reserves() + 1),
      ],
    },
  )
}

test demo_sweep_proceeds_to_other() fail {
  sweep_with(
    all_nodes(),
    Transaction {
      ..sweep_tx(),
      outputs: [
        pot_out(settled(), Some(3), 3, base_deposit()),
        pay(terms().creator, creator_reserves()),
        pay(key_address(other_key), proceeds()),
      ],
    },
  )
}

test demo_sweep_twice() fail {
  sweep_with(
    all_nodes(),
    Transaction {
      ..sweep_tx(),
      inputs: [
        input(ref(2, 0), pot_out(settled(), Some(3), 3, base_deposit() + proceeds())),
        ..tree_refs()
      ],
    },
  )
}

test demo_sweep_open_pot() fail {
  sweep_with(
    all_nodes(),
    Transaction {
      ..sweep_tx(),
      inputs: [input(ref(2, 0), pot_out(Open, Some(3), 0, base_deposit())), ..tree_refs()],
    },
  )
}

test demo_sweep_without_burn() fail {
  sweep_with(all_nodes(), Transaction { ..sweep_tx(), mint: assets.zero })
}

// ---------- Claim ----------

fn receipt(h: Int, start: Int) -> ByteArray {
  receipt_name(terms().draw_id, h, start, 1)
}

fn claim_tx(pot: Output, name: ByteArray, amount: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(ref(2, 0), pot),
      input(
        ref(6, 0),
        Output {
          ..pay(key_address(winner_key), 3_000_000),
          value: token_value(3_000_000, name),
        },
      ),
    ],
    outputs: [
      pot_out(Claimed(key_address(winner_key), 4), Some(3), 3, terms().pot_deposit),
      pay(key_address(winner_key), amount),
    ],
    mint: assets.from_asset(p, name, -1),
    extra_signatories: [winner_key],
  }
}

fn swept() -> Output {
  pot_out(settled(), Some(3), 3, base_deposit() + proceeds())
}

fn prize() -> Int {
  terms().seed + proceeds()
}

test demo_claim_ok_pays_seed_plus_proceeds() {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    claim_tx(swept(), receipt(2, 0), prize()),
  )
}

test demo_claim_before_sweep() fail {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    claim_tx(pot_out(settled(), Some(3), 0, base_deposit()), receipt(2, 0), prize()),
  )
}

test demo_claim_losing_ticket() fail {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(3, 0)),
    claim_tx(swept(), receipt(3, 0), prize()),
  )
}

test demo_claim_short() fail {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    claim_tx(swept(), receipt(2, 0), prize() - 1),
  )
}

test demo_claim_twice() fail {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    claim_tx(
      pot_out(Claimed(key_address(winner_key), 4), Some(3), 3, terms().pot_deposit),
      receipt(2, 0),
      prize(),
    ),
  )
}

test demo_claim_unsigned() fail {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    Transaction {
      ..claim_tx(swept(), receipt(2, 0), prize()),
      extra_signatories: [],
    },
  )
}

// ---------- Reclaim and the unclaimed prize ----------

fn reclaim_tx(pot: Output, amount: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(ref(2, 0), pot), fee()],
    outputs: [pay(terms().creator, amount)],
    mint: assets.from_asset(p, terms().draw_id, -1),
  }
}

test demo_reclaim_unclaimed_prize_refused() fail {
  ok(Reclaim(ref(2, 0)), reclaim_tx(swept(), terms().pot_deposit))
}

test demo_reclaim_unclaimed_prize_refused_even_with_full_value() fail {
  ok(Reclaim(ref(2, 0)), reclaim_tx(swept(), base_deposit() + proceeds()))
}

test demo_reclaim_after_claim_returns_deposit_only() {
  ok(
    Reclaim(ref(2, 0)),
    reclaim_tx(
      pot_out(Claimed(key_address(winner_key), 4), Some(3), 3, terms().pot_deposit),
      terms().pot_deposit,
    ),
  )
}

test demo_reclaim_after_claim_overpaid() fail {
  ok(
    Reclaim(ref(2, 0)),
    reclaim_tx(
      pot_out(Claimed(key_address(winner_key), 4), Some(3), 3, terms().pot_deposit),
      terms().pot_deposit + 1,
    ),
  )
}

test demo_reclaim_open_after_all_closed() {
  ok(
    Reclaim(ref(2, 0)),
    reclaim_tx(pot_out(Open, Some(3), 3, base_deposit()), base_deposit()),
  )
}

test demo_reclaim_open_with_node_outstanding() fail {
  ok(
    Reclaim(ref(2, 0)),
    reclaim_tx(pot_out(Open, Some(3), 2, base_deposit()), base_deposit()),
  )
}

// ---------- Refund and Close never touch a settled draw ----------

fn refund_tx(pot: Output, range_) -> Transaction {
  let name = receipt(2, 0)
  let n = leaf(2)
  Transaction {
    ..placeholder,
    inputs: [
      input(ref(3, 2), node_out(n)),
      input(
        ref(6, 0),
        Output {
          ..pay(key_address(winner_key), 3_000_000),
          value: token_value(3_000_000, name),
        },
      ),
    ],
    reference_inputs: [input(ref(2, 0), pot)],
    outputs: [
      node_out(Node { ..n, refunded: 1 }),
      pay(key_address(winner_key), terms().price),
    ],
    mint: assets.from_asset(p, name, -1),
    extra_signatories: [winner_key],
    validity_range: range_,
  }
}

test demo_refund_open_at_deadline_ok() {
  ok(
    Refund(ref(3, 2), ref(6, 0), receipt(2, 0)),
    refund_tx(pot_out(Open, None, 0, base_deposit()), from(tr())),
  )
}

test demo_refund_one_ms_early() fail {
  ok(
    Refund(ref(3, 2), ref(6, 0), receipt(2, 0)),
    refund_tx(pot_out(Open, None, 0, base_deposit()), from(tr() - 1)),
  )
}

test demo_refund_settled_draw() fail {
  ok(
    Refund(ref(3, 2), ref(6, 0), receipt(2, 0)),
    refund_tx(pot_out(settled(), Some(3), 0, base_deposit()), from(tr())),
  )
}

fn close_tx(pot_in: Output, pot_after: Output, n: Node) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(ref(2, 0), pot_in), input(ref(3, 1), node_out(n))],
    outputs: [pot_after, pay(terms().creator, reserve(terms(), n.h, n.split))],
    mint: assets.from_asset(p, node_name(terms().draw_id, n.h), -1),
    validity_range: from(tr()),
  }
}

test demo_close_root_after_full_refund_ok() {
  let n = Node { ..root(), refunded: 2 }
  ok(
    Close(ref(2, 0), ref(3, 1)),
    close_tx(
      pot_out(Open, None, 0, base_deposit()),
      pot_out(Open, Some(3), 1, base_deposit()),
      n,
    ),
  )
}

test demo_close_with_tickets_outstanding() fail {
  ok(
    Close(ref(2, 0), ref(3, 1)),
    close_tx(
      pot_out(Open, None, 0, base_deposit()),
      pot_out(Open, Some(3), 1, base_deposit()),
      root(),
    ),
  )
}

test demo_close_on_settled_pot() fail {
  let n = Node { ..root(), refunded: 2 }
  ok(
    Close(ref(2, 0), ref(3, 1)),
    close_tx(
      pot_out(settled(), Some(3), 0, base_deposit()),
      pot_out(settled(), Some(3), 1, base_deposit()),
      n,
    ),
  )
}

// ---------- Spend handler ----------

test demo_spend_delegate_requires_own_mint() fail {
  let tx = Transaction { ..settle_tx(), mint: assets.zero }
  spend_handler(Delegate, ref(2, 0), tx)
}

test demo_spend_delegate_with_own_mint() {
  spend_handler(Delegate, ref(2, 0), settle_tx())
}

test demo_settle_wrong_winning_position() fail {
  settle_with(
    Transaction {
      ..settle_tx(),
      outputs: [
        pot_out(Settled(2, 4, transcript(), ser_form(y), 1, 2), Some(3), 0, base_deposit()),
        pay(key_address(starter_key), verify_deposit),
      ],
    },
  )
}

test demo_claim_needs_no_burned_node() {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    Transaction { ..claim_tx(swept(), receipt(2, 0), prize()), reference_inputs: [] },
  )
}

test demo_claim_receipt_of_other_draw() fail {
  let name = receipt_name(draw_id_of(ref(2, 0)), 2, 0, 1)
  ok(Claim(ref(2, 0), ref(6, 0), name), claim_tx(swept(), name, prize()))
}

// ======================================================================
// What the closed demo adds: creation through the gate, provenance-bound
// buying, designated claimants, recovery of stray funds, Settings only at
// creation.
// ======================================================================

fn seed_ref() -> OutputReference {
  ref(1, 0)
}

fn fresh(h: Int) -> Node {
  let t = terms()
  Node(t, h, 0, 0, acc0(magic, p, t.draw_id, h), False, None)
}

fn settings_out(params: Params, at: ByteArray, policy: ByteArray) -> Output {
  Output {
    address: Address { payment_credential: Script(at), stake_credential: None },
    value: assets.from_lovelace(5_000_000)
      |> assets.add(policy, settings_name, 1),
    datum: InlineDatum(
      SettingsDatum {
        current: ProtocolSettings { params },
        next: None,
        next_apply: None,
      },
    ),
    reference_script: None,
  }
}

fn open_params() -> Params {
  Params {
    pause_new_draws: False,
    min_sale_ms: 60_000,
    max_sale_ms: 2_592_000_000,
    min_ticket_price: 2_000_000,
  }
}

fn settings_ref(params: Params) -> Input {
  input(ref(8, 0), settings_out(params, settings_policy, settings_policy))
}

fn create_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(seed_ref(), pay(key_address(creator_key), 100_000_000))],
    reference_inputs: [settings_ref(open_params())],
    outputs: [
      pot_out(Open, None, 0, base_deposit()),
      node_out(fresh(1)),
      pay(key_address(creator_key), 70_000_000),
    ],
    mint: assets.from_asset(p, terms().draw_id, 1)
      |> assets.add(p, node_name(terms().draw_id, 1), 1)
      |> assets.add(gate_p, terms().draw_id, 1),
    extra_signatories: [creator_key],
    validity_range: range(close - 100_000, close),
  }
}

fn create(tx: Transaction) -> Bool {
  ok(Create(terms(), seed_ref()), tx)
}

fn fixtures() -> List<Fixture> {
  [Fixture(ref(1, 1), refund_delay), Fixture(seed_ref(), settle_delay)]
}

fn gate_with(tx: Transaction) -> Bool {
  gate.check(
    fixtures(),
    creator_key,
    buyers(),
    settings_policy,
    settings_name,
    seed_ref(),
    gate_p,
    tx,
  )
}

test demo_reserve_unsplit_root_covers_one_split_only() {
  let t = terms()
  and {
    reserve(t, 1, False) == 3 * t.node_deposit + t.split_reward,
    reserve(t, 1, True) == t.node_deposit,
    reserve(t, 2, False) == t.node_deposit,
    reserve(t, 3, False) == t.node_deposit,
  }
}

test demo_create_ok() {
  create(create_tx())
}

test demo_create_and_gate_accept_the_same_transaction() {
  create(create_tx()) && gate_with(create_tx())
}

test demo_create_without_gate_mint() fail {
  create(
    Transaction {
      ..create_tx(),
      mint: assets.from_asset(p, terms().draw_id, 1)
        |> assets.add(p, node_name(terms().draw_id, 1), 1),
    },
  )
}

test demo_create_gate_token_of_other_seed() fail {
  create(
    Transaction {
      ..create_tx(),
      mint: assets.from_asset(p, terms().draw_id, 1)
        |> assets.add(p, node_name(terms().draw_id, 1), 1)
        |> assets.add(gate_p, draw_id_of(ref(1, 1)), 1),
    },
  )
}

test demo_create_with_two_gate_tokens() fail {
  create(
    Transaction {
      ..create_tx(),
      mint: assets.add(create_tx().mint, gate_p, draw_id_of(ref(1, 1)), 1),
    },
  )
}

test demo_create_root_with_depth9_reserve() fail {
  let n = fresh(1)
  create(
    Transaction {
      ..create_tx(),
      outputs: [
        pot_out(Open, None, 0, base_deposit()),
        at_script(1023 * 3_000_000 + 511 * 2_000_000, node_name(terms().draw_id, 1), n),
      ],
    },
  )
}

test demo_create_sale_longer_than_parameter() fail {
  create(Transaction { ..create_tx(), validity_range: range(close - sale - 1, close) })
}

test demo_create_delay_not_a_parameter() fail {
  let t = Terms { ..terms(), delay: 60_000 }
  ok(
    Create(t, seed_ref()),
    Transaction {
      ..create_tx(),
      outputs: [
        at_script(base_deposit(), t.draw_id, Pot(t, Open, None, 0)),
        at_script(
          reserve(t, 1, False),
          node_name(t.draw_id, 1),
          Node(t, 1, 0, 0, acc0(magic, p, t.draw_id, 1), False, None),
        ),
      ],
    },
  )
}

test demo_create_unsigned() fail {
  create(Transaction { ..create_tx(), extra_signatories: [] })
}

// ---------- Gate ----------

test demo_gate_unknown_seed() fail {
  gate.check(
    fixtures(),
    creator_key,
    buyers(),
    settings_policy,
    settings_name,
    ref(1, 7),
    gate_p,
    Transaction { ..create_tx(), inputs: [input(ref(1, 7), pay(key_address(creator_key), 100_000_000))] },
  )
}

test demo_gate_seed_not_spent() fail {
  gate_with(Transaction { ..create_tx(), inputs: [fee()] })
}

test demo_gate_unsigned() fail {
  gate_with(Transaction { ..create_tx(), extra_signatories: [] })
}

test demo_gate_settings_paused() fail {
  gate_with(
    Transaction {
      ..create_tx(),
      reference_inputs: [settings_ref(Params { ..open_params(), pause_new_draws: True })],
    },
  )
}

test demo_gate_without_settings() fail {
  gate_with(Transaction { ..create_tx(), reference_inputs: [] })
}

test demo_gate_settings_nft_away_from_settings_script() fail {
  gate_with(
    Transaction {
      ..create_tx(),
      reference_inputs: [input(ref(8, 0), settings_out(open_params(), other_key, settings_policy))],
    },
  )
}

test demo_gate_counterfeit_settings_policy() fail {
  gate_with(
    Transaction {
      ..create_tx(),
      reference_inputs: [input(ref(8, 0), settings_out(open_params(), other_key, other_key))],
    },
  )
}

test demo_gate_untyped_settings_datum() fail {
  let bad =
    Output {
      ..settings_out(open_params(), settings_policy, settings_policy),
      datum: InlineDatum(SettingsDatum { current: 7, next: None, next_apply: None }),
    }
  gate_with(Transaction { ..create_tx(), reference_inputs: [input(ref(8, 0), bad)] })
}

test demo_gate_price_below_settings_minimum() fail {
  gate_with(
    Transaction {
      ..create_tx(),
      reference_inputs: [settings_ref(Params { ..open_params(), min_ticket_price: 6_000_000 })],
    },
  )
}

fn pot_with(t: Terms) -> Output {
  at_script(base_deposit(), t.draw_id, Pot(t, Open, None, 0))
}

test demo_gate_other_buyer_set() fail {
  gate_with(
    Transaction {
      ..create_tx(),
      outputs: [pot_with(Terms { ..terms(), buyers: [winner_key, other_key] })],
    },
  )
}

test demo_gate_other_creator() fail {
  gate_with(
    Transaction {
      ..create_tx(),
      outputs: [pot_with(Terms { ..terms(), creator: key_address(other_key) })],
    },
  )
}

test demo_gate_delay_of_other_fixture() fail {
  gate_with(
    Transaction {
      ..create_tx(),
      outputs: [pot_with(Terms { ..terms(), delay: refund_delay })],
    },
  )
}

test demo_gate_two_tokens() fail {
  gate_with(
    Transaction {
      ..create_tx(),
      mint: assets.add(create_tx().mint, gate_p, draw_id_of(ref(1, 1)), 1),
    },
  )
}

test demo_gate_pot_not_at_output_zero() fail {
  let tx = create_tx()
  gate_with(
    Transaction {
      ..tx,
      outputs: [pay(key_address(creator_key), 1_000_000), ..tx.outputs],
    },
  )
}

// ---------- Buy: provenance-bound tickets ----------

fn funding() -> OutputReference {
  ref(4, 0)
}

fn buy_tx(qty: Int) -> Transaction {
  let t = terms()
  let before = fresh(1)
  let name = receipt_name(t.draw_id, 1, 0, qty)
  let split = qty == 2
  let after =
    Node {
      ..before,
      sold: qty,
      acc: fill_acc(before.acc, name, funding().transaction_id, funding().output_index),
      split,
    }
  let minted = assets.from_asset(p, name, 1)
  Transaction {
    ..placeholder,
    inputs: [
      input(ref(3, 1), node_out(before)),
      input(funding(), pay(key_address(winner_key), 50_000_000)),
    ],
    outputs: if split {
      [
        node_out(after),
        Output { ..pay(key_address(winner_key), 3_000_000), value: token_value(3_000_000, name) },
        node_out(fresh(2)),
        node_out(fresh(3)),
      ]
    } else {
      [
        node_out(after),
        Output { ..pay(key_address(winner_key), 3_000_000), value: token_value(3_000_000, name) },
      ]
    },
    mint: if split {
      minted
        |> assets.add(p, node_name(t.draw_id, 2), 1)
        |> assets.add(p, node_name(t.draw_id, 3), 1)
    } else {
      minted
    },
    extra_signatories: [winner_key],
    validity_range: range(close - 100_000, close),
  }
}

fn buy(qty: Int, tx: Transaction) -> Bool {
  ok(Buy(ref(3, 1), funding(), key_address(winner_key), qty), tx)
}

test demo_buy_one_ok() {
  buy(1, buy_tx(1))
}

test demo_buy_two_splits_root_ok_and_conserves() {
  let t = terms()
  and {
    buy(2, buy_tx(2)),
    // old reserve + principal == new reserve + principal + children + reward
    reserve(t, 1, False) + 2 * t.price == reserve(t, 1, True) + 2 * t.price + 2 * t.node_deposit + t.split_reward,
  }
}

test demo_buy_with_outsider_input() fail {
  let tx = buy_tx(1)
  buy(
    1,
    Transaction {
      ..tx,
      inputs: list.concat(tx.inputs, [input(ref(4, 1), pay(key_address(other_key), 50_000_000))]),
    },
  )
}

test demo_buy_spending_a_preexisting_order_utxo() fail {
  let tx = buy_tx(1)
  let order =
    Output {
      address: script(),
      value: assets.from_lovelace(8_000_000),
      datum: InlineDatum(Order(terms(), key_address(winner_key), 1, #"00")),
      reference_script: None,
    }
  buy(1, Transaction { ..tx, inputs: list.concat(tx.inputs, [input(ref(4, 2), order)]) })
}

test demo_buy_holder_not_a_buyer() fail {
  let tx = buy_tx(1)
  ok(
    Buy(ref(3, 1), funding(), key_address(other_key), 1),
    Transaction {
      ..tx,
      inputs: [
        input(ref(3, 1), node_out(fresh(1))),
        input(funding(), pay(key_address(other_key), 50_000_000)),
      ],
      extra_signatories: [other_key],
    },
  )
}

test demo_buy_unsigned() fail {
  buy(1, Transaction { ..buy_tx(1), extra_signatories: [] })
}

test demo_buy_signed_but_funded_by_other_key() fail {
  let tx = buy_tx(1)
  buy(
    1,
    Transaction {
      ..tx,
      inputs: [
        input(ref(3, 1), node_out(fresh(1))),
        input(funding(), pay(key_address(other_key), 50_000_000)),
      ],
    },
  )
}

test demo_buy_funding_ref_not_spent() fail {
  ok(Buy(ref(3, 1), ref(4, 9), key_address(winner_key), 1), buy_tx(1))
}

// Naming the node itself as the funding input, with the accumulator computed
// over that reference so that only the funding check can reject it.
test demo_buy_funding_ref_is_the_node() fail {
  let t = terms()
  let before = fresh(1)
  let name = receipt_name(t.draw_id, 1, 0, 1)
  let tx = buy_tx(1)
  expect [_, r] = tx.outputs
  let after =
    Node {
      ..before,
      sold: 1,
      acc: fill_acc(before.acc, name, ref(3, 1).transaction_id, ref(3, 1).output_index),
    }
  ok(
    Buy(ref(3, 1), ref(3, 1), key_address(winner_key), 1),
    Transaction { ..tx, outputs: [node_out(after), r] },
  )
}

// Control for the test above: the same construction with the real funding
// reference is accepted, so the rejection comes from the funding check.
test demo_buy_funding_ref_control_ok() {
  let t = terms()
  let before = fresh(1)
  let name = receipt_name(t.draw_id, 1, 0, 1)
  let tx = buy_tx(1)
  expect [_, r] = tx.outputs
  let after =
    Node {
      ..before,
      sold: 1,
      acc: fill_acc(before.acc, name, funding().transaction_id, funding().output_index),
    }
  ok(
    Buy(ref(3, 1), funding(), key_address(winner_key), 1),
    Transaction { ..tx, outputs: [node_out(after), r] },
  )
}

test demo_buy_receipt_to_other() fail {
  let tx = buy_tx(1)
  expect [n, r] = tx.outputs
  buy(1, Transaction { ..tx, outputs: [n, Output { ..r, address: key_address(buyer2_key) }] })
}

test demo_buy_node_short_one_lovelace() fail {
  let tx = buy_tx(1)
  expect [n, r] = tx.outputs
  buy(1, Transaction { ..tx, outputs: [Output { ..n, value: assets.add(n.value, #"", #"", -1) }, r] })
}

test demo_buy_at_close() fail {
  buy(1, Transaction { ..buy_tx(1), validity_range: range(close, close + 1000) })
}

test demo_buy_three_tickets() fail {
  buy(3, buy_tx(1))
}

// ---------- Claimant, stray funds, Settings independence ----------

test demo_claim_by_holder_outside_buyer_set() fail {
  let tx = claim_tx(swept(), receipt(2, 0), prize())
  expect [pot, recpt] = tx.inputs
  expect [pot_o, _] = tx.outputs
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    Transaction {
      ..tx,
      inputs: [pot, Input { ..recpt, output: Output { ..recpt.output, address: key_address(other_key) } }],
      outputs: [
        Output { ..pot_o, datum: InlineDatum(Pot(terms(), Claimed(key_address(other_key), 4), Some(3), 3)) },
        pay(key_address(other_key), prize()),
      ],
      extra_signatories: [other_key],
    },
  )
}

test demo_claim_needs_no_settings_reference() {
  let tx = claim_tx(swept(), receipt(2, 0), prize())
  tx.reference_inputs == [] && ok(Claim(ref(2, 0), ref(6, 0), receipt(2, 0)), tx)
}

test demo_refund_ok_while_settings_paused() {
  let tx = refund_tx(pot_out(Open, None, 0, base_deposit()), from(tr()))
  ok(
    Refund(ref(3, 2), ref(6, 0), receipt(2, 0)),
    Transaction {
      ..tx,
      reference_inputs: [
        settings_ref(Params { ..open_params(), pause_new_draws: True }),
        ..tx.reference_inputs
      ],
    },
  )
}

fn stray(value: assets.Assets) -> Output {
  Output {
    address: script(),
    value,
    datum: InlineDatum(Order(terms(), key_address(other_key), 9, #"")),
    reference_script: None,
  }
}

fn cancel_tx(value: assets.Assets, to: Address) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(ref(4, 3), stray(value))],
    outputs: [Output { ..pay(to, 0), value }],
    extra_signatories: [other_key],
  }
}

test demo_cancel_stray_funds_back_to_owner() {
  let v = assets.from_lovelace(7_777_777)
  spend_handler(Cancel, ref(4, 3), cancel_tx(v, key_address(other_key)))
}

test demo_cancel_stray_funds_to_someone_else() fail {
  let v = assets.from_lovelace(7_777_777)
  spend_handler(Cancel, ref(4, 3), cancel_tx(v, key_address(winner_key)))
}

test demo_cancel_stray_unsigned() fail {
  let v = assets.from_lovelace(7_777_777)
  spend_handler(Cancel, ref(4, 3), Transaction { ..cancel_tx(v, key_address(other_key)), extra_signatories: [] })
}

test demo_cancel_cannot_take_a_protocol_token() fail {
  let v = token_value(7_000_000, receipt(2, 0))
  spend_handler(Cancel, ref(4, 3), cancel_tx(v, key_address(other_key)))
}
