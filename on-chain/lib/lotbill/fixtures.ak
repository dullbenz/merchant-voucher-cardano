//// Test fixtures: well-formed LotBill transactions, built the way
//// spec/lottery.md says the off-chain builders build them, and small
//// mutators that tests use to derive each negative case from a passing one.
//// Only tests use this module; nothing here is compiled into the validator.

use aiken/collection/list
use aiken/interval.{
  Finite, Interval, IntervalBound, NegativeInfinity, PositiveInfinity,
}
use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, Mint, NoDatum, Output, OutputReference, ScriptPurpose,
  Spend, Transaction, ValidityRange, placeholder,
}
use helpers
use lotbill/encoding
use lotbill/types.{
  CloseShard, CreateDraw, DrawTerms, Fill, OrderDatum, PotDatum, ReclaimPot,
  Refund, Seal, Sealed, ShardDatum,
}
use protocol_settings.{Params}

// ---------- Identities ----------

/// The script hash = policy id of the validator under test.
pub const policy =
  #"abababababababababababababababababababababababababababab"

pub const magic = 1

/// The real refund delay: seven days.
pub const delay = 604_800_000

pub const close = 1_800_000_000_000

pub const day = 86_400_000

pub const creator_key =
  #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"

pub const creator_stake =
  #"c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2"

pub const owner_key =
  #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

pub const recipient_key =
  #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

pub const recipient_stake =
  #"b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3"

pub const filler_key =
  #"f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"

pub const other_key =
  #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

pub const foreign_policy =
  #"fefefefefefefefefefefefefefefefefefefefefefefefefefefefe"

pub const foreign_script =
  #"fdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfdfd"

/// A distinct out-ref per `n`.
pub fn ref(n: Int, ix: Int) -> OutputReference {
  OutputReference {
    transaction_id: bytearray.from_int_big_endian(n, 32),
    output_index: ix,
  }
}

pub fn seed_ref() -> OutputReference {
  ref(1, 3)
}

pub fn pot_ref() -> OutputReference {
  ref(2, 0)
}

pub fn shard_ref(index: Int) -> OutputReference {
  ref(3, index)
}

pub fn order_ref() -> OutputReference {
  ref(4, 1)
}

pub fn order_ref_2() -> OutputReference {
  ref(4, 2)
}

pub fn fee_ref() -> OutputReference {
  ref(5, 0)
}

pub fn receipt_ref() -> OutputReference {
  ref(6, 0)
}

pub fn key_address(key: ByteArray) -> Address {
  address.from_verification_key(key)
}

pub fn creator() -> Address {
  address.from_verification_key(creator_key)
    |> address.with_delegation_key(creator_stake)
}

pub fn owner() -> Address {
  address.from_verification_key(owner_key)
}

pub fn recipient() -> Address {
  address.from_verification_key(recipient_key)
    |> address.with_delegation_key(recipient_stake)
}

pub fn script_address() -> Address {
  Address { payment_credential: Script(policy), stake_credential: None }
}

pub fn draw_id() -> ByteArray {
  encoding.draw_id_of(seed_ref())
}

pub fn terms() -> DrawTerms {
  DrawTerms {
    draw_id: draw_id(),
    creator: creator(),
    k: 2,
    ticket_price: 5_000_000,
    close_time: close,
    seed: 10_000_000,
    pot_deposit: 2_600_000,
    shard_deposit: 2_600_000,
  }
}

// ---------- Validity ranges, as the ledger presents them ----------

/// [lo, hi): lower inclusive, upper exclusive.
pub fn range(lo: Int, hi: Int) -> ValidityRange {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(lo), is_inclusive: True },
    upper_bound: IntervalBound { bound_type: Finite(hi), is_inclusive: False },
  }
}

/// [lo, +inf)
pub fn from(lo: Int) -> ValidityRange {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(lo), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: PositiveInfinity,
      is_inclusive: True,
    },
  }
}

/// (-inf, hi)
pub fn until(hi: Int) -> ValidityRange {
  Interval {
    lower_bound: IntervalBound {
      bound_type: NegativeInfinity,
      is_inclusive: True,
    },
    upper_bound: IntervalBound { bound_type: Finite(hi), is_inclusive: False },
  }
}

pub fn tr(t: DrawTerms) -> Int {
  t.close_time + delay
}

// ---------- Outputs ----------

pub fn key_input(r: OutputReference, key: ByteArray, lovelace: Int) -> Input {
  Input {
    output_reference: r,
    output: Output {
      address: key_address(key),
      value: assets.from_lovelace(lovelace),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

pub fn pot_output(t: DrawTerms, sealed: Option<Sealed>) -> Output {
  Output {
    address: script_address(),
    value: assets.from_lovelace(t.pot_deposit + t.seed)
      |> assets.add(policy, t.draw_id, 1),
    datum: InlineDatum(PotDatum { terms: t, sealed }),
    reference_script: None,
  }
}

/// A shard state.
pub type Shard {
  index: Int,
  sold: Int,
  refunded: Int,
  acc: ByteArray,
}

pub fn new_shard(t: DrawTerms, index: Int) -> Shard {
  Shard {
    index,
    sold: 0,
    refunded: 0,
    acc: encoding.acc0(magic, policy, t.draw_id, index),
  }
}

pub fn shard_datum(t: DrawTerms, s: Shard) -> Data {
  let d: Data =
    ShardDatum {
      terms: t,
      index: s.index,
      sold: s.sold,
      refunded: s.refunded,
      acc: s.acc,
    }
  d
}

pub fn pot_datum(t: DrawTerms, sealed: Option<Sealed>) -> Data {
  let d: Data = PotDatum { terms: t, sealed }
  d
}

pub fn shard_output(t: DrawTerms, s: Shard) -> Output {
  Output {
    address: script_address(),
    value: assets.from_lovelace(
      t.shard_deposit + t.ticket_price * ( s.sold - s.refunded ),
    )
      |> assets.add(policy, encoding.shard_name(t.draw_id, s.index), 1),
    datum: InlineDatum(
      ShardDatum {
        terms: t,
        index: s.index,
        sold: s.sold,
        refunded: s.refunded,
        acc: s.acc,
      },
    ),
    reference_script: None,
  }
}

/// An order's fields other than its terms.
pub type Order {
  qty: Int,
  max_filler_fee: Int,
  receipt_lovelace: Int,
  owner: Address,
  recipient: Address,
}

pub fn order() -> Order {
  Order {
    qty: 3,
    max_filler_fee: 500_000,
    receipt_lovelace: 1_700_000,
    owner: owner(),
    recipient: recipient(),
  }
}

pub fn order_funding(t: DrawTerms, o: Order) -> Int {
  o.qty * t.ticket_price + o.receipt_lovelace + o.max_filler_fee
}

pub fn order_datum(t: DrawTerms, o: Order) -> Data {
  let d: Data = OrderDatum {
    terms: t,
    qty: o.qty,
    max_filler_fee: o.max_filler_fee,
    receipt_lovelace: o.receipt_lovelace,
    owner: o.owner,
    recipient: o.recipient,
  }
  d
}

pub fn order_output(t: DrawTerms, o: Order) -> Output {
  Output {
    address: script_address(),
    value: assets.from_lovelace(order_funding(t, o)),
    datum: InlineDatum(order_datum(t, o)),
    reference_script: None,
  }
}

pub fn payout(to: Address, lovelace: Int) -> Output {
  Output {
    address: to,
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

pub fn change(key: ByteArray) -> Output {
  payout(key_address(key), 7_000_000)
}

// ---------- Transactions ----------

pub fn create_tx(t: DrawTerms, params: Params) -> Transaction {
  let action: Data =
    CreateDraw { seed_ref: seed_ref(), pot_ix: 0, shard_ixs: [1, 2] }
  Transaction {
    ..placeholder,
    inputs: [key_input(seed_ref(), creator_key, 50_000_000 + t.seed)],
    reference_inputs: [helpers.mock_settings_input(params)],
    outputs: [
      pot_output(t, None),
      shard_output(t, new_shard(t, 0)),
      shard_output(t, new_shard(t, 1)),
      change(creator_key),
    ],
    mint: assets.from_asset(policy, t.draw_id, 1)
      |> assets.add(policy, encoding.shard_name(t.draw_id, 0), 1)
      |> assets.add(policy, encoding.shard_name(t.draw_id, 1), 1),
    validity_range: range(t.close_time - 2 * day, t.close_time - day),
    redeemers: [Pair(Mint(policy), action)],
  }
}

/// Fill `o` on shard state `s` (at `shard_ref(s.index)`): shard successor at
/// output 0, receipt at output 1.
pub fn fill_tx(t: DrawTerms, o: Order, s: Shard) -> Transaction {
  let sref = shard_ref(s.index)
  let action: Data =
    Fill { order_ref: order_ref(), shard_ref: sref, shard_ix: 0, receipt_ix: 1 }
  let name = encoding.receipt_name(t.draw_id, s.index, s.sold, o.qty)
  let next =
    Shard {
      ..s,
      sold: s.sold + o.qty,
      acc: encoding.fill_acc(s.acc, name, order_ref()),
    }
  Transaction {
    ..placeholder,
    inputs: [
      Input { output_reference: order_ref(), output: order_output(t, o) },
      Input { output_reference: sref, output: shard_output(t, s) },
      key_input(fee_ref(), filler_key, 5_000_000),
    ],
    outputs: [
      shard_output(t, next),
      Output {
        address: o.recipient,
        value: assets.from_lovelace(o.receipt_lovelace)
          |> assets.add(policy, name, 1),
        datum: NoDatum,
        reference_script: None,
      },
      change(filler_key),
    ],
    mint: assets.from_asset(policy, name, 1),
    validity_range: range(t.close_time - day, t.close_time),
    redeemers: [
      Pair(Spend(order_ref()), action),
      Pair(Spend(sref), action),
      Pair(Mint(policy), action),
    ],
  }
}

/// The receipt a fill of `qty` at `start` on shard `index` produced, held by
/// the recipient.
pub fn receipt_input(
  t: DrawTerms,
  index: Int,
  start: Int,
  qty: Int,
  holder: Address,
) -> Input {
  Input {
    output_reference: receipt_ref(),
    output: Output {
      address: holder,
      value: assets.from_lovelace(1_700_000)
        |> assets.add(
            policy,
            encoding.receipt_name(t.draw_id, index, start, qty),
            1,
          ),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// Refund the receipt for `qty` tickets at `start` from shard state `s`:
/// shard successor at output 0, payout at output 1.
pub fn refund_tx(t: DrawTerms, s: Shard, start: Int, qty: Int) -> Transaction {
  let sref = shard_ref(s.index)
  let action: Data =
    Refund { receipt_ref: receipt_ref(), shard_ix: 0, payout_ix: 1 }
  let name = encoding.receipt_name(t.draw_id, s.index, start, qty)
  Transaction {
    ..placeholder,
    inputs: [
      Input { output_reference: sref, output: shard_output(t, s) },
      receipt_input(t, s.index, start, qty, recipient()),
    ],
    outputs: [
      shard_output(t, Shard { ..s, refunded: s.refunded + qty }),
      payout(recipient(), qty * t.ticket_price),
      change(recipient_key),
    ],
    mint: assets.from_asset(policy, name, -1),
    validity_range: from(tr(t)),
    extra_signatories: [recipient_key],
    redeemers: [Pair(Spend(sref), action), Pair(Mint(policy), action)],
  }
}

pub fn cancel_tx(t: DrawTerms, o: Order) -> Transaction {
  cancel_output_tx(order_output(t, o), o.owner)
}

/// Cancel any UTxO at `order_ref()`; pays its whole value to `to`, signed by
/// the owner key.
pub fn cancel_output_tx(spent: Output, to: Address) -> Transaction {
  let action: Data = types.Cancel { payout_ix: 0 }
  Transaction {
    ..placeholder,
    inputs: [
      Input { output_reference: order_ref(), output: spent },
      key_input(fee_ref(), owner_key, 5_000_000),
    ],
    outputs: [
      Output {
        address: to,
        value: spent.value,
        datum: NoDatum,
        reference_script: None,
      },
      change(owner_key),
    ],
    extra_signatories: [owner_key],
    redeemers: [Pair(Spend(order_ref()), action)],
  }
}

pub fn reclaim_tx(t: DrawTerms, sealed: Option<Sealed>) -> Transaction {
  let action: Data = ReclaimPot { payout_ix: 0 }
  Transaction {
    ..placeholder,
    inputs: [
      Input { output_reference: pot_ref(), output: pot_output(t, sealed) },
      key_input(fee_ref(), creator_key, 5_000_000),
    ],
    outputs: [
      payout(t.creator, t.pot_deposit + t.seed),
      change(creator_key),
    ],
    mint: assets.from_asset(policy, t.draw_id, -1),
    validity_range: from(tr(t)),
    extra_signatories: [creator_key],
    redeemers: [Pair(Spend(pot_ref()), action), Pair(Mint(policy), action)],
  }
}

pub fn close_shard_tx(t: DrawTerms, s: Shard) -> Transaction {
  let sref = shard_ref(s.index)
  let action: Data = CloseShard { payout_ix: 0 }
  Transaction {
    ..placeholder,
    inputs: [
      Input { output_reference: sref, output: shard_output(t, s) },
      key_input(fee_ref(), creator_key, 5_000_000),
    ],
    outputs: [
      payout(
        t.creator,
        t.shard_deposit + t.ticket_price * ( s.sold - s.refunded ),
      ),
      change(creator_key),
    ],
    mint: assets.from_asset(
      policy,
      encoding.shard_name(t.draw_id, s.index),
      -1,
    ),
    validity_range: from(tr(t)),
    extra_signatories: [creator_key],
    redeemers: [Pair(Spend(sref), action), Pair(Mint(policy), action)],
  }
}

/// The transcript root for two shard states.
pub fn root_of(t: DrawTerms, s0: Shard, s1: Shard) -> ByteArray {
  encoding.transcript_root(
    magic,
    policy,
    t.draw_id,
    [
      encoding.ShardState { index: 0, acc: s0.acc, sold: s0.sold },
      encoding.ShardState { index: 1, acc: s1.acc, sold: s1.sold },
    ],
  )
}

/// Seal with shard 0 and shard 1 referenced at `shard_ref(0)`, `shard_ref(1)`.
pub fn seal_tx(t: DrawTerms, s0: Shard, s1: Shard) -> Transaction {
  let action: Data =
    Seal { pot_ix: 0, shard_refs: [shard_ref(0), shard_ref(1)] }
  Transaction {
    ..placeholder,
    inputs: [
      Input { output_reference: pot_ref(), output: pot_output(t, None) },
      key_input(fee_ref(), filler_key, 5_000_000),
    ],
    reference_inputs: [
      Input { output_reference: shard_ref(0), output: shard_output(t, s0) },
      Input { output_reference: shard_ref(1), output: shard_output(t, s1) },
    ],
    outputs: [
      pot_output(
        t,
        Some(Sealed { root: root_of(t, s0, s1), total: s0.sold + s1.sold }),
      ),
      change(filler_key),
    ],
    validity_range: from(t.close_time),
    redeemers: [Pair(Spend(pot_ref()), action)],
  }
}

// ---------- Mutators ----------

pub fn map_output(tx: Transaction, ix: Int, f: fn(Output) -> Output) -> Transaction {
  Transaction {
    ..tx,
    outputs: list.indexed_map(
      tx.outputs,
      fn(i, o) {
        if i == ix {
          f(o)
        } else {
          o
        }
      },
    ),
  }
}

pub fn set_output(tx: Transaction, ix: Int, o: Output) -> Transaction {
  map_output(tx, ix, fn(_) { o })
}

pub fn map_input(
  tx: Transaction,
  r: OutputReference,
  f: fn(Output) -> Output,
) -> Transaction {
  Transaction {
    ..tx,
    inputs: list.map(
      tx.inputs,
      fn(i) {
        if i.output_reference == r {
          Input { ..i, output: f(i.output) }
        } else {
          i
        }
      },
    ),
  }
}

pub fn add_input(tx: Transaction, i: Input) -> Transaction {
  Transaction { ..tx, inputs: list.concat(tx.inputs, [i]) }
}

pub fn drop_input(tx: Transaction, r: OutputReference) -> Transaction {
  Transaction {
    ..tx,
    inputs: list.filter(tx.inputs, fn(i) { i.output_reference != r }),
  }
}

/// Replace every redeemer's value with `action`.
pub fn all_redeemers(tx: Transaction, action: Data) -> Transaction {
  Transaction {
    ..tx,
    redeemers: list.map(
      tx.redeemers,
      fn(p) {
        let Pair(purpose, _) = p
        Pair(purpose, action)
      },
    ),
  }
}

pub fn with_mint(tx: Transaction, mint: Assets) -> Transaction {
  Transaction { ..tx, mint: mint }
}

pub fn with_range(tx: Transaction, r: ValidityRange) -> Transaction {
  Transaction { ..tx, validity_range: r }
}

pub fn with_signers(tx: Transaction, keys: List<ByteArray>) -> Transaction {
  Transaction { ..tx, extra_signatories: keys }
}

pub fn add_lovelace(o: Output, n: Int) -> Output {
  Output { ..o, value: assets.add(o.value, "", "", n) }
}

pub fn with_datum(o: Output, d: Data) -> Output {
  Output { ..o, datum: InlineDatum(d) }
}

pub fn with_address(o: Output, a: Address) -> Output {
  Output { ..o, address: a }
}

pub fn with_redeemers(
  tx: Transaction,
  redeemers: Pairs<ScriptPurpose, Data>,
) -> Transaction {
  Transaction { ..tx, redeemers: redeemers }
}

/// Replace the redeemer of one purpose.
pub fn set_redeemer(
  tx: Transaction,
  purpose: ScriptPurpose,
  action: Data,
) -> Transaction {
  Transaction {
    ..tx,
    redeemers: list.map(
      tx.redeemers,
      fn(p) {
        let Pair(q, r) = p
        if q == purpose {
          Pair(q, action)
        } else {
          Pair(q, r)
        }
      },
    ),
  }
}

pub fn drop_redeemer(tx: Transaction, purpose: ScriptPurpose) -> Transaction {
  Transaction {
    ..tx,
    redeemers: list.filter(
      tx.redeemers,
      fn(p) {
        let Pair(q, _) = p
        q != purpose
      },
    ),
  }
}

/// Remove the mint and its redeemer: the consistent "no mint" variant.
pub fn without_mint(tx: Transaction) -> Transaction {
  drop_redeemer(with_mint(tx, assets.zero), Mint(policy))
}

pub fn add_token(o: Output, p: ByteArray, name: ByteArray, n: Int) -> Output {
  Output { ..o, value: assets.add(o.value, p, name, n) }
}
