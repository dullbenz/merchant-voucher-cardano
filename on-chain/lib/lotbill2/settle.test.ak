//// Handler tests for the devnet-only settle validator (lib/lotbill2/settle.ak).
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
use lotbill2/settle.{
  Begin, Claim, Claimed, Close, Delegate, Discard, DiscCheck, Done, Merged,
  Node, Open, Pot, Reclaim, Refund, Settle, Settled, Sweep, Terms, Verify,
  magic, mint_handler, reserve, settle_delay, spend_handler, verify_deposit,
  verify_token,
}

const p = #"abababababababababababababababababababababababababababab"

const close = 1_800_000_000_000

const creator_key = #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"

const starter_key = #"5151515151515151515151515151515151515151515151515151515151"

const winner_key = #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const other_key = #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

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
  mint_handler(action, p, tx)
}

// ---------- Verify token names ----------

test verify_name_is_28_bytes_and_distinct_from_other_roles() {
  let t = terms()
  let n = vname()
  and {
    bytearray.length(n) == 28,
    bytearray.length(t.draw_id) == 24,
    bytearray.length(node_name(t.draw_id, 1)) == 26,
    bytearray.length(receipt_name(t.draw_id, 1, 0, 1)) == 32,
  }
}

test verify_name_depends_on_anchor_draw_and_policy() {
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

test begin_ok() {
  ok(Begin(verify(DiscCheck(0, 0)), anchor()), begin_tx(verify(DiscCheck(0, 0))))
}

test begin_anchor_in_datum_differs() fail {
  let v = Verify { ..verify(DiscCheck(0, 0)), anchor: ref(8, 0) }
  ok(Begin(v, anchor()), begin_tx(v))
}

test begin_starter_differs_from_anchor_owner() fail {
  let v = Verify { ..verify(DiscCheck(0, 0)), starter: key_address(other_key) }
  ok(Begin(v, anchor()), begin_tx(v))
}

test begin_anchor_not_spent() fail {
  let v = verify(DiscCheck(0, 0))
  ok(Begin(v, anchor()), Transaction { ..begin_tx(v), inputs: [fee()] })
}

test begin_name_of_another_anchor() fail {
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

test begin_two_tokens() fail {
  let v = verify(DiscCheck(0, 0))
  ok(
    Begin(v, anchor()),
    Transaction { ..begin_tx(v), mint: assets.from_asset(p, vname(), 2) },
  )
}

test begin_script_anchor() fail {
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

test begin_wrong_total() fail {
  let v = Verify { ..verify(DiscCheck(0, 0)), total: 3 }
  ok(Begin(v, anchor()), begin_tx(v))
}

test begin_wrong_root() fail {
  let v = Verify { ..verify(DiscCheck(0, 0)), root: #"00" }
  ok(Begin(v, anchor()), begin_tx(v))
}

test begin_not_at_start_phase() fail {
  let v = verify(Done)
  ok(Begin(v, anchor()), begin_tx(v))
}

test begin_after_deadline() fail {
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

test settle_ok() {
  settle_with(settle_tx())
}

test settle_last_millisecond_ok() {
  settle_with(Transaction { ..settle_tx(), validity_range: range(tr() - 1, tr()) })
}

test settle_at_refund_deadline() fail {
  settle_with(
    Transaction { ..settle_tx(), validity_range: range(close + 1, tr() + 1) },
  )
}

test settle_deposit_to_operator() fail {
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

test settle_deposit_short() fail {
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

test settle_unfinished_verification() fail {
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

test settle_twice() fail {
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

test settle_wrong_winner() fail {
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

test settle_verify_token_of_other_anchor() fail {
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

test settle_transcript_mismatch() fail {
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

test discard_after_deadline_without_pot() {
  ok(Discard(ref(7, 0)), discard_tx(from(tr()), [], starter(), verify_deposit))
}

test discard_one_ms_before_deadline_without_pot() fail {
  ok(
    Discard(ref(7, 0)),
    discard_tx(from(tr() - 1), [], starter(), verify_deposit),
  )
}

test discard_after_settle_with_pot() {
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

test discard_while_open() fail {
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

test discard_with_counterfeit_pot() fail {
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

test discard_to_operator() fail {
  ok(
    Discard(ref(7, 0)),
    discard_tx(from(tr()), [], key_address(other_key), verify_deposit),
  )
}

test discard_short() fail {
  ok(Discard(ref(7, 0)), discard_tx(from(tr()), [], starter(), verify_deposit - 1))
}

test discard_without_burn() fail {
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

test sweep_ok() {
  sweep_with(all_nodes(), sweep_tx())
}

test sweep_missing_node() fail {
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

test sweep_repeated_node() fail {
  let tx = sweep_tx()
  sweep_with([ref(3, 1), ref(3, 2), ref(3, 2)], Transaction { ..tx, inputs: list.take(tx.inputs, 3) })
}

test sweep_creator_takes_one_lovelace_of_proceeds() fail {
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

test sweep_proceeds_to_other() fail {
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

test sweep_twice() fail {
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

test sweep_open_pot() fail {
  sweep_with(
    all_nodes(),
    Transaction {
      ..sweep_tx(),
      inputs: [input(ref(2, 0), pot_out(Open, Some(3), 0, base_deposit())), ..tree_refs()],
    },
  )
}

test sweep_without_burn() fail {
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

test claim_ok_pays_seed_plus_proceeds() {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    claim_tx(swept(), receipt(2, 0), prize()),
  )
}

test claim_before_sweep() fail {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    claim_tx(pot_out(settled(), Some(3), 0, base_deposit()), receipt(2, 0), prize()),
  )
}

test claim_losing_ticket() fail {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(3, 0)),
    claim_tx(swept(), receipt(3, 0), prize()),
  )
}

test claim_short() fail {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    claim_tx(swept(), receipt(2, 0), prize() - 1),
  )
}

test claim_twice() fail {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    claim_tx(
      pot_out(Claimed(key_address(winner_key), 4), Some(3), 3, terms().pot_deposit),
      receipt(2, 0),
      prize(),
    ),
  )
}

test claim_unsigned() fail {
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

test reclaim_unclaimed_prize_refused() fail {
  ok(Reclaim(ref(2, 0)), reclaim_tx(swept(), terms().pot_deposit))
}

test reclaim_unclaimed_prize_refused_even_with_full_value() fail {
  ok(Reclaim(ref(2, 0)), reclaim_tx(swept(), base_deposit() + proceeds()))
}

test reclaim_after_claim_returns_deposit_only() {
  ok(
    Reclaim(ref(2, 0)),
    reclaim_tx(
      pot_out(Claimed(key_address(winner_key), 4), Some(3), 3, terms().pot_deposit),
      terms().pot_deposit,
    ),
  )
}

test reclaim_after_claim_overpaid() fail {
  ok(
    Reclaim(ref(2, 0)),
    reclaim_tx(
      pot_out(Claimed(key_address(winner_key), 4), Some(3), 3, terms().pot_deposit),
      terms().pot_deposit + 1,
    ),
  )
}

test reclaim_open_after_all_closed() {
  ok(
    Reclaim(ref(2, 0)),
    reclaim_tx(pot_out(Open, Some(3), 3, base_deposit()), base_deposit()),
  )
}

test reclaim_open_with_node_outstanding() fail {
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

test refund_open_at_deadline_ok() {
  ok(
    Refund(ref(3, 2), ref(6, 0), receipt(2, 0)),
    refund_tx(pot_out(Open, None, 0, base_deposit()), from(tr())),
  )
}

test refund_one_ms_early() fail {
  ok(
    Refund(ref(3, 2), ref(6, 0), receipt(2, 0)),
    refund_tx(pot_out(Open, None, 0, base_deposit()), from(tr() - 1)),
  )
}

test refund_settled_draw() fail {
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

test close_root_after_full_refund_ok() {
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

test close_with_tickets_outstanding() fail {
  ok(
    Close(ref(2, 0), ref(3, 1)),
    close_tx(
      pot_out(Open, None, 0, base_deposit()),
      pot_out(Open, Some(3), 1, base_deposit()),
      root(),
    ),
  )
}

test close_on_settled_pot() fail {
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

test spend_delegate_requires_own_mint() fail {
  let tx = Transaction { ..settle_tx(), mint: assets.zero }
  spend_handler(Delegate, ref(2, 0), tx)
}

test spend_delegate_with_own_mint() {
  spend_handler(Delegate, ref(2, 0), settle_tx())
}

test settle_wrong_winning_position() fail {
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

test claim_needs_no_burned_node() {
  ok(
    Claim(ref(2, 0), ref(6, 0), receipt(2, 0)),
    Transaction { ..claim_tx(swept(), receipt(2, 0), prize()), reference_inputs: [] },
  )
}

test claim_receipt_of_other_draw() fail {
  let name = receipt_name(draw_id_of(ref(2, 0)), 2, 0, 1)
  ok(Claim(ref(2, 0), ref(6, 0), name), claim_tx(swept(), name, prize()))
}
