use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/interval.{
  Finite, Interval, IntervalBound, NegativeInfinity, PositiveInfinity,
}
use cardano/address.{Address, Inline, Pointer, Script, VerificationKey}
use cardano/assets.{PolicyId}
use cardano/certificate.{RetireStakePool}
use cardano/governance.{
  GovernanceActionId, NicePoll, ProposalProcedure, StakePool, Yes,
}
use cardano/transaction.{
  InlineDatum, Input, Mint, Output, OutputReference, Spend,
  Transaction,
}
use aiken/primitive/bytearray
use helpers.{test_settings_policy, test_settings_token_name}
use protocol_settings
use lotbill/encoding
use lotbill/fixtures as fx
use lotbill/rules.{Config}
use lotbill/types.{
  Action, Cancel, CloseShard, CreateDraw, DrawTerms, Fill, ReclaimPot, Refund,
  Seal, Sealed,
}

// LotBill escrow (spec/lottery.md): draws, bulk orders, fills, receipts,
// cancels, seven-day pull refunds and an optional transcript seal.
//
// This deployment only refunds. There is no settlement or payout action, and
// the script is immutable, so draws created under it can never select or pay
// a winner.
//
// One validator, so the policy id equals the script hash and pots, shards and
// orders share one address. Parameters (all part of the hash):
// - settings_policy, settings_token_name: the contracts-library Settings NFT,
//   read in CreateDraw only.
// - network_magic: bound into every shard accumulator and transcript root.
// - refund_delay_ms: 604,800,000 (seven days) on the canonical instance.
validator lottery(
  settings_policy: PolicyId,
  settings_token_name: ByteArray,
  network_magic: Int,
  refund_delay_ms: Int,
) {
  mint(action: Action, policy_id: PolicyId, self: Transaction) {
    rules.mint_handler(
      Config {
        settings_policy,
        settings_token_name,
        network_magic,
        refund_delay_ms,
      },
      action,
      policy_id,
      self,
    )
  }

  // The datum is read from the spent output by `rules`, which derives the
  // input's role from its asset and datum together.
  spend(
    _datum: Option<Data>,
    action: Action,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    rules.spend_handler(
      Config {
        settings_policy,
        settings_token_name,
        network_magic,
        refund_delay_ms,
      },
      action,
      own_ref,
      self,
    )
  }

  else(_) {
    fail
  }
}

// ============================================================================
// Tests (spec/acceptance.md). Each test runs every execution of this script
// that the ledger would run for the transaction, through the real handlers.
// Foreign scripts are assumed to approve, so a rejection is this script's own.
// ============================================================================

/// Run the mint handler (if the policy mints or burns) and the spend handler
/// for every spent input at the script address, as the ledger would. A
/// missing or undecodable redeemer rejects, as on chain.
fn run(tx: Transaction) -> Bool {
  let p = fx.policy
  let spends =
    list.filter(
      tx.inputs,
      fn(i) { i.output.address.payment_credential == Script(p) },
    )
  let mints = !dict.is_empty(assets.tokens(tx.mint, p))
  let ran = spends != [] || mints
  let spends_ok =
    list.all(
      spends,
      fn(i) {
        when pairs.get_first(tx.redeemers, Spend(i.output_reference)) is {
          Some(r) ->
            if r is action: Action {
              let datum =
                when i.output.datum is {
                  InlineDatum(d) -> Some(d)
                  _ -> None
                }
              lottery.spend(
                test_settings_policy,
                test_settings_token_name,
                fx.magic,
                fx.delay,
                datum,
                action,
                i.output_reference,
                tx,
              )
            } else {
              False
            }
          None -> False
        }
      },
    )
  let mint_ok =
    if mints {
      when pairs.get_first(tx.redeemers, Mint(p)) is {
        Some(r) ->
          if r is action: Action {
            lottery.mint(
              test_settings_policy,
              test_settings_token_name,
              fx.magic,
              fx.delay,
              action,
              p,
              tx,
            )
          } else {
            False
          }
        None -> False
      }
    } else {
      True
    }
  ran && spends_ok && mint_ok
}

/// Only the mint handler, with `action` as its own redeemer.
fn mint_only(tx: Transaction, action: Action) -> Bool {
  lottery.mint(
    test_settings_policy,
    test_settings_token_name,
    fx.magic,
    fx.delay,
    action,
    fx.policy,
    tx,
  )
}

/// Only the spend handler for the input at `r`, with `action`.
fn spend_only(tx: Transaction, r: OutputReference, action: Action) -> Bool {
  lottery.spend(
    test_settings_policy,
    test_settings_token_name,
    fx.magic,
    fx.delay,
    None,
    action,
    r,
    tx,
  )
}

/// Handler-level isolation: one handler passes on `base` and rejects each
/// mutation. Used where another execution would mask the condition under test.
fn isolate(
  handler: fn(Transaction) -> Bool,
  base: Transaction,
  mutations: List<Transaction>,
) -> Bool {
  handler(base) && list.all(mutations, fn(tx) { !handler(tx) })
}

/// The base transaction passes and every mutation is rejected.
fn sweep(base: Transaction, mutations: List<Transaction>) -> Bool {
  run(base) && list.all(mutations, fn(tx) { !run(tx) })
}

// ---------- Known-answer encodings (spec/vectors/hashes.json) ----------

const v_policy = #"11111111111111111111111111111111111111111111111111111111"

fn v_seed() -> OutputReference {
  OutputReference {
    transaction_id: #"a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a001",
    output_index: 3,
  }
}

fn v_order() -> OutputReference {
  OutputReference {
    transaction_id: #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b002",
    output_index: 1,
  }
}

const v_draw_id = #"b02f6e9c8e0f0cf1be1af8516a571e1149ce94caa06ab094"

const v_acc0_0 =
  #"0cdbe7a45a49ca9c52780efc5045f56c51397cd5c1e978635f8bf504accbdd9f"

const v_acc0_1 =
  #"e95d933834fc0afb79e932b9c88f23444d75bfad6ec47216d4a3aaceb92c4bb9"

const v_receipt =
  #"b02f6e9c8e0f0cf1be1af8516a571e1149ce94caa06ab0940100000005000003"

const v_acc1_after_fill =
  #"b6818d9697eac8414a576799c34e7448179e1d295433d18c37d47cbb6af61318"

const v_root =
  #"04b12acbd10e13f51d71bc2aa8edca0be192984acb60a1f01baedbce62132116"

test vector_draw_id() {
  encoding.draw_id_of(v_seed()) == v_draw_id
}

test vector_acc0() {
  and {
    encoding.acc0(1, v_policy, v_draw_id, 0) == v_acc0_0,
    encoding.acc0(1, v_policy, v_draw_id, 1) == v_acc0_1,
  }
}

test vector_receipt_name() {
  and {
    encoding.receipt_name(v_draw_id, 1, 5, 3) == v_receipt,
    encoding.parse_receipt(v_receipt) == Some(
      encoding.ReceiptId { draw_id: v_draw_id, index: 1, start: 5, qty: 3 },
    ),
  }
}

test vector_fill_acc() {
  encoding.fill_acc(v_acc0_1, v_receipt, v_order()) == v_acc1_after_fill
}

test vector_transcript_root() {
  encoding.transcript_root(
    1,
    v_policy,
    v_draw_id,
    [
      encoding.ShardState { index: 0, acc: v_acc0_0, sold: 0 },
      encoding.ShardState { index: 1, acc: v_acc1_after_fill, sold: 8 },
    ],
  ) == v_root
}

// ---------- Shared bases ----------

fn t() -> DrawTerms {
  fx.terms()
}

fn other_draw() -> DrawTerms {
  DrawTerms { ..fx.terms(), draw_id: encoding.draw_id_of(fx.ref(99, 0)) }
}

fn as_data(a: Action) -> Data {
  let d: Data = a
  d
}

fn create_base() -> Transaction {
  fx.create_tx(t(), helpers.open_params)
}

fn create_act() -> Action {
  CreateDraw { seed_ref: fx.seed_ref(), pot_ix: 0, shard_ixs: [1, 2] }
}

fn fill_act() -> Action {
  Fill {
    order_ref: fx.order_ref(),
    shard_ref: fx.shard_ref(0),
    shard_ix: 0,
    receipt_ix: 1,
  }
}

fn refund_act() -> Action {
  Refund { receipt_ref: fx.receipt_ref(), shard_ix: 0, payout_ix: 1 }
}

fn create_action(pot_ix: Int, shard_ixs: List<Int>) -> Data {
  as_data(CreateDraw { seed_ref: fx.seed_ref(), pot_ix, shard_ixs })
}

fn fill_base() -> Transaction {
  fx.fill_tx(t(), fx.order(), fx.new_shard(t(), 0))
}

fn fill_action(
  order_ref: OutputReference,
  shard_ref: OutputReference,
  shard_ix: Int,
  receipt_ix: Int,
) -> Data {
  as_data(Fill { order_ref, shard_ref, shard_ix, receipt_ix })
}

/// The shard successor the base fill must produce.
fn fill_next() -> fx.Shard {
  let s = fx.new_shard(t(), 0)
  let name = encoding.receipt_name(t().draw_id, 0, 0, 3)
  fx.Shard {
    ..s,
    sold: 3,
    acc: encoding.fill_acc(s.acc, name, fx.order_ref()),
  }
}

fn refund_shard() -> fx.Shard {
  fx.Shard { ..fx.new_shard(t(), 1), sold: 8 }
}

/// Refund of the receipt for tickets 5..7 on shard 1 (sold 8).
fn refund_base() -> Transaction {
  fx.refund_tx(t(), refund_shard(), 5, 3)
}

fn refund_action(receipt_ref: OutputReference, shard_ix: Int, payout_ix: Int) {
  as_data(Refund { receipt_ref, shard_ix, payout_ix })
}

fn closable_shard() -> fx.Shard {
  fx.Shard { ..fx.new_shard(t(), 0), sold: 4, refunded: 4 }
}

fn close_base() -> Transaction {
  fx.close_shard_tx(t(), closable_shard())
}

fn reclaim_base() -> Transaction {
  fx.reclaim_tx(t(), None)
}

fn cancel_base() -> Transaction {
  fx.cancel_tx(t(), fx.order())
}

fn seal_s0() -> fx.Shard {
  fx.Shard { ..fx.new_shard(t(), 0), sold: 3 }
}

fn seal_s1() -> fx.Shard {
  fx.Shard { ..fx.new_shard(t(), 1), sold: 5 }
}

fn seal_base() -> Transaction {
  fx.seal_tx(t(), seal_s0(), seal_s1())
}

fn sealed_value() -> Option<Sealed> {
  Some(Sealed { root: fx.root_of(t(), seal_s0(), seal_s1()), total: 8 })
}

fn script_with_stake() -> Address {
  Address {
    payment_credential: Script(fx.policy),
    stake_credential: Some(Inline(VerificationKey(fx.other_key))),
  }
}

fn pointer_address(key: ByteArray) -> Address {
  Address {
    payment_credential: VerificationKey(key),
    stake_credential: Some(
      Pointer { slot_number: 1, transaction_index: 2, certificate_index: 3 },
    ),
  }
}

fn foreign_script_address() -> Address {
  Address { payment_credential: Script(fx.foreign_script), stake_credential: None }
}

fn foreign_token(o: Output) -> Output {
  fx.add_token(o, fx.foreign_policy, "x", 1)
}

fn bound(b: interval.IntervalBoundType, inclusive: Bool) -> IntervalBound {
  IntervalBound { bound_type: b, is_inclusive: inclusive }
}

fn iv(
  lo: interval.IntervalBoundType,
  lo_incl: Bool,
  hi: interval.IntervalBoundType,
  hi_incl: Bool,
) -> Interval {
  Interval { lower_bound: bound(lo, lo_incl), upper_bound: bound(hi, hi_incl) }
}

// ---------- Create: identities and bounded terms ----------

test create_ok() {
  run(create_base())
}

test create_ok_zero_seed() {
  run(fx.create_tx(DrawTerms { ..t(), seed: 0 }, helpers.open_params))
}

test create_rejects_wrong_draw_id() {
  sweep(
    create_base(),
    [
      // Terms, pot token and shard tokens all for a draw id the seed does not give.
      fx.create_tx(other_draw(), helpers.open_params),
      // Tokens minted for the seed's draw id, but terms for another: the pot
      // holds the seed's pot token, the shards hold the other draw's shard
      // tokens, taken from an input.
      {
        let x = other_draw()
        let base = create_base()
        let held = fx.key_input(fx.ref(97, 0), fx.creator_key, 5_000_000)
        let held =
          Input {
            ..held,
            output: Output {
              ..held.output,
              value: held.output.value
                |> assets.add(fx.policy, encoding.shard_name(x.draw_id, 0), 1)
                |> assets.add(fx.policy, encoding.shard_name(x.draw_id, 1), 1),
            },
          }
        let pot = fx.pot_output(x, None)
        Transaction {
          ..fx.add_input(base, held),
          outputs: [
            Output {
              ..pot,
              value: assets.from_lovelace(x.pot_deposit + x.seed)
                |> assets.add(fx.policy, t().draw_id, 1),
            },
            fx.shard_output(x, fx.new_shard(x, 0)),
            fx.shard_output(x, fx.new_shard(x, 1)),
            fx.change(fx.creator_key),
          ],
        }
      },
      // The redeemer names another spent input as the seed.
      fx.create_tx(t(), helpers.open_params)
        |> fx.add_input(fx.key_input(fx.ref(99, 0), fx.creator_key, 5_000_000))
        |> fx.set_redeemer(
            Mint(fx.policy),
            as_data(
              CreateDraw { seed_ref: fx.ref(99, 0), pot_ix: 0, shard_ixs: [1, 2] },
            ),
          ),
    ],
  )
}

test create_rejects_seed_not_spent() {
  let base = create_base()
  sweep(
    base,
    [
      fx.drop_input(base, fx.seed_ref())
        |> fx.add_input(fx.key_input(fx.ref(98, 0), fx.creator_key, 70_000_000)),
    ],
  )
}

test create_rejects_mint_sweep() {
  let base = create_base()
  let id = t().draw_id
  sweep(
    base,
    [
      // Extra token.
      fx.with_mint(
        base,
        assets.add(base.mint, fx.policy, encoding.shard_name(id, 2), 1),
      ),
      // Missing shard token.
      fx.with_mint(
        base,
        assets.add(base.mint, fx.policy, encoding.shard_name(id, 1), -1),
      ),
      // Quantity 2.
      fx.with_mint(base, assets.add(base.mint, fx.policy, id, 1)),
      // Foreign policy minted alongside.
      fx.with_mint(base, assets.add(base.mint, fx.foreign_policy, "x", 1)),
    ],
  )
}

test create_rejects_script_input() {
  // An order at the script address is spent in the same transaction.
  let tx =
    create_base()
      |> fx.add_input(
          Input {
            output_reference: fx.order_ref(),
            output: fx.order_output(t(), fx.order()),
          },
        )
      |> fx.with_redeemers(
          [
            Pair(Spend(fx.order_ref()), create_action(0, [1, 2])),
            Pair(Mint(fx.policy), create_action(0, [1, 2])),
          ],
        )
  and {
    run(create_base()),
    !run(tx),
    // The mint handler rejects on its own, whatever the spend does, with the
    // spend's redeemer present or absent.
    isolate(
      mint_only(_, create_act()),
      create_base(),
      [tx, fx.drop_redeemer(tx, Spend(fx.order_ref()))],
    ),
  }
}

test create_rejects_settings_paused() {
  sweep(
    create_base(),
    [
      fx.create_tx(
        t(),
        protocol_settings.Params { ..helpers.open_params, pause_new_draws: True },
      ),
    ],
  )
}

test create_rejects_settings_missing() fail {
  // The real Settings UTxO is absent; a lookalike without the settings NFT
  // carries an unpaused value. Reading Settings fails, so the script fails.
  let forged =
    Input {
      ..helpers.mock_settings_input(helpers.open_params),
      output: Output {
        ..helpers.mock_settings_input(helpers.open_params).output,
        value: assets.from_lovelace(2_000_000),
      },
    }
  run(Transaction { ..create_base(), reference_inputs: [forged] })
}

test create_rejects_terms_sweep() {
  let p = helpers.open_params
  let c = fx.create_tx(_, p)
  sweep(
    create_base(),
    [
      c(DrawTerms { ..t(), k: 1 }),
      c(DrawTerms { ..t(), k: 3 }),
      c(DrawTerms { ..t(), ticket_price: 1_999_999 }),
      c(DrawTerms { ..t(), ticket_price: 1_000_000_000_001 }),
      fx.create_tx(
        t(),
        protocol_settings.Params { ..p, min_ticket_price: 5_000_001 },
      ),
      c(DrawTerms { ..t(), seed: -1 }),
      c(DrawTerms { ..t(), pot_deposit: 2_599_999 }),
      c(DrawTerms { ..t(), shard_deposit: 2_599_999 }),
      c(DrawTerms { ..t(), close_time: fx.close + 1 }),
      c(DrawTerms { ..t(), creator: pointer_address(fx.creator_key) }),
      c(DrawTerms { ..t(), creator: foreign_script_address() }),
    ],
  )
}

test create_rejects_sale_too_short() {
  let base = create_base()
  let close = fx.close
  and {
    // latest = close - 60,000: exactly the hard minimum, accepted.
    run(fx.with_range(base, fx.range(close - fx.day, close - 59_999))),
    // latest = close - 59,999: one millisecond short.
    !run(fx.with_range(base, fx.range(close - fx.day, close - 59_998))),
    // Settings narrows the minimum to two days.
    !run(
      fx.create_tx(
        t(),
        protocol_settings.Params {
          ..helpers.open_params,
          min_sale_ms: 2 * fx.day,
        },
      ),
    ),
  }
}

test create_rejects_sale_too_long() {
  let base = create_base()
  let close = fx.close
  let thirty_days = 2_592_000_000
  and {
    run(fx.with_range(base, fx.range(close - thirty_days, close - fx.day))),
    !run(fx.with_range(base, fx.range(close - thirty_days - 1, close - fx.day))),
    // Settings narrows the maximum to one day.
    !run(
      fx.create_tx(
        t(),
        protocol_settings.Params { ..helpers.open_params, max_sale_ms: fx.day },
      ),
    ),
  }
}

test create_rejects_output_sweep() {
  let base = create_base()
  let s0 = fx.new_shard(t(), 0)
  let s1 = fx.new_shard(t(), 1)
  sweep(
    base,
    [
      fx.map_output(base, 0, fx.add_lovelace(_, 1)),
      fx.map_output(base, 0, fx.with_address(_, script_with_stake())),
      fx.map_output(
        base,
        0,
        fx.with_datum(_, fx.pot_datum(t(), Some(Sealed { root: #"00", total: 0 }))),
      ),
      fx.map_output(
        base,
        1,
        fx.with_datum(_, fx.shard_datum(t(), fx.Shard { ..s0, sold: 1 })),
      ),
      fx.map_output(
        base,
        1,
        fx.with_datum(_, fx.shard_datum(t(), fx.Shard { ..s0, acc: s1.acc })),
      ),
      fx.map_output(
        base,
        1,
        fx.with_datum(_, fx.shard_datum(t(), fx.Shard { ..s0, index: 1 })),
      ),
      // Shards in each other's slots.
      fx.set_output(
        fx.set_output(base, 1, fx.shard_output(t(), s1)),
        2,
        fx.shard_output(t(), s0),
      ),
      fx.map_output(base, 2, fx.add_lovelace(_, 1)),
      fx.map_output(
        base,
        0,
        fn(o) { Output { ..o, reference_script: Some(fx.foreign_script) } },
      ),
    ],
  )
}

test create_rejects_output_aliasing() {
  let base = create_base()
  let r = fx.set_redeemer(base, Mint(fx.policy), _)
  sweep(
    base,
    [
      r(create_action(1, [1, 2])),
      r(create_action(0, [1, 1])),
      r(create_action(0, [1, 9])),
      r(create_action(-1, [1, 2])),
      r(create_action(0, [1])),
      r(create_action(0, [1, 2, 3])),
    ],
  )
}

// ---------- Fill: coupling and retry ----------

test fill_ok() {
  run(fill_base())
}

test fill_retry_ok_other_shard_state() {
  // The same signed order fills against a later state of the same shard.
  let later =
    fx.Shard {
      ..fx.new_shard(t(), 0),
      sold: 7,
      acc: encoding.fill_acc(
        fx.new_shard(t(), 0).acc,
        encoding.receipt_name(t().draw_id, 0, 0, 7),
        fx.ref(42, 0),
      ),
    }
  run(fx.fill_tx(t(), fx.order(), later))
}

test fill_retry_ok_other_shard() {
  run(fx.fill_tx(t(), fx.order(), fx.new_shard(t(), 1)))
}

test fill_rejects_terms_mismatch_sweep() {
  let base = fill_base()
  let o = fx.order()
  let with_order_terms =
    fn(t2: DrawTerms) {
      fx.map_input(
        base,
        fx.order_ref(),
        fx.with_datum(_, fx.order_datum(t2, o)),
      )
    }
  sweep(
    base,
    [
      with_order_terms(DrawTerms { ..t(), draw_id: other_draw().draw_id }),
      with_order_terms(DrawTerms { ..t(), creator: fx.owner() }),
      with_order_terms(DrawTerms { ..t(), k: 3 }),
      with_order_terms(DrawTerms { ..t(), ticket_price: 4_000_000 }),
      with_order_terms(DrawTerms { ..t(), close_time: fx.close + 1_000 }),
      with_order_terms(DrawTerms { ..t(), seed: 0 }),
      with_order_terms(DrawTerms { ..t(), pot_deposit: 3_000_000 }),
      with_order_terms(DrawTerms { ..t(), shard_deposit: 3_000_000 }),
    ],
  )
}

test fill_rejects_order_funding_sweep() {
  let base = fill_base()
  sweep(
    base,
    [
      fx.map_input(base, fx.order_ref(), fx.add_lovelace(_, -1)),
      fx.map_input(base, fx.order_ref(), fx.add_lovelace(_, 1)),
      fx.map_input(base, fx.order_ref(), foreign_token),
    ],
  )
}

test fill_rejects_order_fields_sweep() {
  let o = fx.order()
  let s = fx.new_shard(t(), 0)
  let f = fx.fill_tx(t(), _, s)
  sweep(
    fill_base(),
    [
      f(fx.Order { ..o, qty: 0 }),
      // A negative quantity cannot form a receipt name; only the order changes.
      fx.map_input(
        fill_base(),
        fx.order_ref(),
        fn(_) { fx.order_output(t(), fx.Order { ..o, qty: -1 }) },
      ),
      f(fx.Order { ..o, qty: 10_001 }),
      f(fx.Order { ..o, max_filler_fee: -1 }),
      f(fx.Order { ..o, receipt_lovelace: 1_699_999 }),
      f(fx.Order { ..o, recipient: foreign_script_address() }),
      f(fx.Order { ..o, recipient: pointer_address(fx.recipient_key) }),
    ],
  )
}

test fill_rejects_shard_overflow() {
  let s = fx.new_shard(t(), 0)
  and {
    // 999,997 + 3 = 1,000,000: the maximum, accepted.
    run(fx.fill_tx(t(), fx.order(), fx.Shard { ..s, sold: 999_997 })),
    !run(fx.fill_tx(t(), fx.order(), fx.Shard { ..s, sold: 999_998 })),
    // A shard state with a negative count (unreachable from CreateDraw) is
    // rejected before any receipt name is formed.
    !run(
      fx.map_input(
        fx.fill_tx(t(), fx.order(), s),
        fx.shard_ref(0),
        fx.with_datum(_, fx.shard_datum(t(), fx.Shard { ..s, sold: -1 })),
      ),
    ),
  }
}

test fill_rejects_receipt_output_sweep() {
  let base = fill_base()
  let wrong_name = encoding.receipt_name(t().draw_id, 0, 1, 3)
  sweep(
    base,
    [
      fx.map_output(base, 1, fx.with_address(_, fx.owner())),
      fx.map_output(base, 1, fx.add_lovelace(_, -1)),
      fx.map_output(base, 1, fx.add_lovelace(_, 1)),
      fx.map_output(base, 1, fx.with_datum(_, as_data(Cancel { payout_ix: 0 }))),
      // A consistently minted and delivered receipt under the wrong name.
      fx.map_output(
        fx.with_mint(base, assets.from_asset(fx.policy, wrong_name, 1)),
        1,
        fn(o) {
          Output {
            ..o,
            value: assets.from_lovelace(fx.order().receipt_lovelace)
              |> assets.add(fx.policy, wrong_name, 1),
          }
        },
      ),
    ],
  )
}

test fill_rejects_shard_output_sweep() {
  let base = fill_base()
  let next = fill_next()
  let datum = fn(s: fx.Shard) { fx.map_output(base, 0, fx.with_datum(_, fx.shard_datum(t(), s))) }
  sweep(
    base,
    [
      fx.map_output(base, 0, fx.add_lovelace(_, -1)),
      fx.map_output(base, 0, fx.add_lovelace(_, 1)),
      datum(fx.Shard { ..next, acc: fx.new_shard(t(), 0).acc }),
      datum(fx.Shard { ..next, sold: 4 }),
      datum(fx.Shard { ..next, refunded: 1 }),
      fx.map_output(
        base,
        0,
        fx.with_datum(_, fx.shard_datum(DrawTerms { ..t(), seed: 1 }, next)),
      ),
      fx.map_output(base, 0, fx.with_address(_, script_with_stake())),
    ],
  )
}

test fill_rejects_mint_sweep() {
  let base = fill_base()
  let name = encoding.receipt_name(t().draw_id, 0, 0, 3)
  sweep(
    base,
    [
      // Two receipts.
      fx.with_mint(
        base,
        assets.add(
          base.mint,
          fx.policy,
          encoding.receipt_name(t().draw_id, 0, 3, 3),
          1,
        ),
      ),
      fx.with_mint(base, assets.from_asset(fx.policy, name, 2)),
      // No receipt, with and without the leftover mint redeemer.
      fx.without_mint(base),
      fx.with_mint(base, assets.zero),
      // Wrong name.
      fx.with_mint(
        base,
        assets.from_asset(fx.policy, encoding.receipt_name(t().draw_id, 1, 0, 3), 1),
      ),
      // A foreign mint alongside.
      fx.with_mint(base, assets.add(base.mint, fx.foreign_policy, "x", 1)),
    ],
  )
}

test fill_rejects_input_set_sweep() {
  let base = fill_base()
  let oref = fx.order_ref()
  let sref = fx.shard_ref(0)
  let all = fx.all_redeemers(base, _)
  sweep(
    base,
    [
      // No order.
      fx.drop_input(base, oref) |> fx.drop_redeemer(Spend(oref)),
      // A third script input: a second order, under the same action.
      fx.add_input(
        base,
        Input { output_reference: fx.order_ref_2(), output: fx.order_output(t(), fx.order()) },
      )
        |> fx.with_redeemers(
            [
              Pair(Spend(oref), fill_action(oref, sref, 0, 1)),
              Pair(Spend(sref), fill_action(oref, sref, 0, 1)),
              Pair(Spend(fx.order_ref_2()), fill_action(oref, sref, 0, 1)),
              Pair(Mint(fx.policy), fill_action(oref, sref, 0, 1)),
            ],
          ),
      // order_ref = shard_ref.
      all(fill_action(sref, sref, 0, 1)),
      all(fill_action(oref, oref, 0, 1)),
      // References swapped.
      all(fill_action(sref, oref, 0, 1)),
      // A pot or a shard in the order's place.
      fx.map_input(base, oref, fn(_) { fx.pot_output(t(), None) }),
      fx.map_input(base, oref, fn(_) { fx.shard_output(t(), fx.new_shard(t(), 1)) }),
    ],
  ) && isolate(
    mint_only(_, fill_act()),
    base,
    [
      // A third script input with no redeemer of its own.
      fx.add_input(
        base,
        Input { output_reference: fx.order_ref_2(), output: fx.order_output(t(), fx.order()) },
      ),
    ],
  )
}

test fill_rejects_output_aliasing() {
  let base = fill_base()
  let oref = fx.order_ref()
  let sref = fx.shard_ref(0)
  let all = fx.all_redeemers(base, _)
  sweep(
    base,
    [
      all(fill_action(oref, sref, 0, 0)),
      all(fill_action(oref, sref, 1, 1)),
      all(fill_action(oref, sref, 0, 9)),
      all(fill_action(oref, sref, -1, 1)),
    ],
  )
}

// ---------- Roles: mix-ups across actions; state is never an order ----------

test role_pot_rejects_other_actions() {
  let pot = fx.pot_output(t(), None)
  sweep(
    reclaim_base(),
    [
      // Fill with the pot as the order.
      fx.map_input(fill_base(), fx.order_ref(), fn(_) { pot }),
      // Cancel of the pot, paying its value to the creator.
      fx.cancel_output_tx(pot, t().creator),
      fx.cancel_output_tx(pot, fx.owner()),
      // Refund with the pot as the shard.
      fx.map_input(refund_base(), fx.shard_ref(1), fn(_) { pot }),
      // CloseShard of the pot, burning the pot token.
      fx.map_input(close_base(), fx.shard_ref(0), fn(_) { pot })
        |> fx.with_mint(assets.from_asset(fx.policy, t().draw_id, -1)),
    ],
  )
}

test role_shard_rejects_other_actions() {
  let shard = fx.shard_output(t(), closable_shard())
  let shard_burn =
    assets.from_asset(fx.policy, encoding.shard_name(t().draw_id, 0), -1)
  sweep(
    close_base(),
    [
      fx.cancel_output_tx(shard, t().creator),
      fx.cancel_output_tx(shard, fx.owner()),
      // Seal on a shard in the pot's place.
      fx.map_input(seal_base(), fx.pot_ref(), fn(_) { shard }),
      // ReclaimPot of a shard, burning the shard token.
      fx.map_input(reclaim_base(), fx.pot_ref(), fn(_) { shard })
        |> fx.with_mint(shard_burn),
    ],
  )
}

test role_order_rejects_other_actions() {
  let order = fx.order_output(t(), fx.order())
  sweep(
    cancel_base(),
    [
      fx.map_input(refund_base(), fx.shard_ref(1), fn(_) { order }),
      fx.map_input(seal_base(), fx.pot_ref(), fn(_) { order }),
      fx.map_input(reclaim_base(), fx.pot_ref(), fn(_) { order }),
      fx.map_input(close_base(), fx.shard_ref(0), fn(_) { order }),
      // The order named as the shard of a fill.
      fx.map_input(fill_base(), fx.shard_ref(0), fn(_) { order }),
    ],
  )
}

test role_order_datum_with_lottery_token_has_no_role() {
  let order = fx.order_output(t(), fx.order())
  let id = t().draw_id
  let holding =
    [
      fx.add_token(order, fx.policy, id, 1),
      fx.add_token(order, fx.policy, encoding.shard_name(id, 0), 1),
      fx.add_token(order, fx.policy, encoding.receipt_name(id, 0, 0, 3), 1),
    ]
  and {
    run(cancel_base()),
    // Neither cancellable...
    list.all(holding, fn(o) { !run(fx.cancel_output_tx(o, fx.owner())) }),
    // ...nor fillable.
    list.all(
      holding,
      fn(o) { !run(fx.map_input(fill_base(), fx.order_ref(), fn(_) { o })) },
    ),
  }
}

test role_tokenless_lookalike_has_no_role() {
  let strip =
    fn(o: Output) {
      Output { ..o, value: assets.from_lovelace(assets.lovelace_of(o.value)) }
    }
  sweep(
    reclaim_base(),
    [
      fx.map_input(reclaim_base(), fx.pot_ref(), strip),
      fx.map_input(seal_base(), fx.pot_ref(), strip),
      fx.map_input(refund_base(), fx.shard_ref(1), strip),
      fx.map_input(close_base(), fx.shard_ref(0), strip),
      fx.map_input(fill_base(), fx.shard_ref(0), strip),
    ],
  )
}

// ---------- Redeemer agreement and delegation ----------

test redeemer_mixed_actions_rejected() {
  let base = fill_base()
  let second = fx.order_ref_2()
  sweep(
    base,
    [
      // The shard is spent under Refund while the order and mint say Fill.
      fx.set_redeemer(
        base,
        Spend(fx.shard_ref(0)),
        refund_action(fx.receipt_ref(), 0, 1),
      ),
      // A fill and the cancel of a second order in one transaction.
      fx.add_input(
        base,
        Input { output_reference: second, output: fx.order_output(t(), fx.order()) },
      )
        |> fx.with_redeemers(
            list.concat(base.redeemers, [Pair(Spend(second), as_data(Cancel { payout_ix: 3 }))]),
          )
        |> fn(tx) {
            Transaction {
              ..tx,
              outputs: list.concat(
                tx.outputs,
                [fx.payout(fx.owner(), fx.order_funding(t(), fx.order()))],
              ),
              extra_signatories: [fx.owner_key],
            }
          },
    ],
  )
}

test redeemer_argument_mismatch_rejected() {
  let base = fill_base()
  let oref = fx.order_ref()
  let sref = fx.shard_ref(0)
  let rbase = refund_base()
  sweep(
    base,
    [
      // The mint's indexes differ from the spends'.
      fx.set_redeemer(base, Mint(fx.policy), fill_action(oref, sref, 1, 0)),
      // One spend's indexes differ.
      fx.set_redeemer(base, Spend(oref), fill_action(oref, sref, 1, 0)),
      // Refund: spend and mint disagree on the payout index.
      fx.set_redeemer(
        rbase,
        Spend(fx.shard_ref(1)),
        refund_action(fx.receipt_ref(), 0, 2),
      ),
    ],
  ) && and {
    // Each checker rejects a transaction whose other redeemers differ from
    // its own action, or that carries a redeemer for another purpose.
    isolate(
      mint_only(_, create_act()),
      create_base(),
      [
        fx.set_redeemer(create_base(), Mint(fx.policy), create_action(0, [2, 1])),
        Transaction {
          ..create_base(),
          redeemers: list.concat(
            create_base().redeemers,
            [Pair(Spend(fx.seed_ref()), as_data(create_act()))],
          ),
        },
      ],
    ),
    isolate(
      mint_only(_, fill_act()),
      base,
      [
        fx.set_redeemer(base, Spend(oref), as_data(Cancel { payout_ix: 0 })),
        fx.set_redeemer(base, Mint(fx.policy), fill_action(oref, sref, 1, 0)),
      ],
    ),
    isolate(
      mint_only(_, refund_act()),
      rbase,
      [
        // Same data under a foreign mint, a withdrawal and a key input's spend.
        Transaction {
          ..rbase,
          redeemers: list.concat(
            rbase.redeemers,
            [Pair(Mint(fx.foreign_policy), as_data(refund_act()))],
          ),
        },
        Transaction {
          ..rbase,
          redeemers: list.concat(
            rbase.redeemers,
            [
              Pair(
                transaction.Withdraw(VerificationKey(fx.other_key)),
                as_data(refund_act()),
              ),
            ],
          ),
        },
        Transaction {
          ..rbase,
          redeemers: list.concat(
            rbase.redeemers,
            [Pair(Spend(fx.receipt_ref()), as_data(refund_act()))],
          ),
        },
      ],
    ),
    isolate(
      mint_only(_, ReclaimPot { payout_ix: 0 }),
      reclaim_base(),
      [fx.set_redeemer(reclaim_base(), Spend(fx.pot_ref()), as_data(ReclaimPot { payout_ix: 1 }))],
    ),
    isolate(
      mint_only(_, CloseShard { payout_ix: 0 }),
      close_base(),
      [fx.set_redeemer(close_base(), Spend(fx.shard_ref(0)), as_data(CloseShard { payout_ix: 1 }))],
    ),
    isolate(
      spend_only(_, fx.order_ref(), Cancel { payout_ix: 0 }),
      cancel_base(),
      [
        Transaction {
          ..cancel_base(),
          redeemers: list.concat(
            cancel_base().redeemers,
            [Pair(Spend(fx.fee_ref()), as_data(Cancel { payout_ix: 0 }))],
          ),
        },
      ],
    ),
    isolate(
      spend_only(_, fx.pot_ref(), Seal { pot_ix: 0, shard_refs: [fx.shard_ref(0), fx.shard_ref(1)] }),
      seal_base(),
      [
        Transaction {
          ..seal_base(),
          redeemers: list.concat(
            seal_base().redeemers,
            [Pair(Spend(fx.fee_ref()), as_data(Seal { pot_ix: 0, shard_refs: [fx.shard_ref(0), fx.shard_ref(1)] }))],
          ),
        },
      ],
    ),
  }
}

test spend_delegation_requires_mint() {
  sweep(
    fill_base(),
    [
      fx.without_mint(fill_base()),
      fx.without_mint(refund_base()),
      fx.without_mint(reclaim_base()),
      fx.without_mint(close_base()),
      // The mint field is empty but the mint redeemer is left in place.
      fx.with_mint(refund_base(), assets.zero),
      fx.with_mint(reclaim_base(), assets.zero),
      fx.with_mint(close_base(), assets.zero),
    ],
  ) && and {
    // A delegating spend checks its own input's role and that the mint
    // redeemer equals its own, whatever the mint handler would say.
    isolate(
      spend_only(_, fx.order_ref(), fill_act()),
      fill_base(),
      [
        fx.map_input(fill_base(), fx.order_ref(), fn(_) { fx.shard_output(t(), fx.new_shard(t(), 1)) }),
        fx.set_redeemer(fill_base(), Mint(fx.policy), fill_action(fx.order_ref(), fx.shard_ref(0), 1, 0)),
      ],
    ),
    isolate(
      spend_only(_, fx.shard_ref(0), fill_act()),
      fill_base(),
      [fx.map_input(fill_base(), fx.shard_ref(0), fn(_) { fx.order_output(t(), fx.order()) })],
    ),
    isolate(
      spend_only(_, fx.shard_ref(1), refund_act()),
      refund_base(),
      [
        fx.map_input(refund_base(), fx.shard_ref(1), fn(_) { fx.order_output(t(), fx.order()) }),
        fx.set_redeemer(refund_base(), Mint(fx.policy), refund_action(fx.receipt_ref(), 0, 2)),
      ],
    ),
    isolate(
      spend_only(_, fx.pot_ref(), ReclaimPot { payout_ix: 0 }),
      reclaim_base(),
      [fx.map_input(reclaim_base(), fx.pot_ref(), fn(_) { fx.shard_output(t(), closable_shard()) })],
    ),
    isolate(
      spend_only(_, fx.shard_ref(0), CloseShard { payout_ix: 0 }),
      close_base(),
      [fx.map_input(close_base(), fx.shard_ref(0), fn(_) { fx.pot_output(t(), None) })],
    ),
  }
}

test handler_rejects_wrong_action_kind() {
  let m =
    fn(a: Action, tx: Transaction) {
      lottery.mint(
        test_settings_policy,
        test_settings_token_name,
        fx.magic,
        fx.delay,
        a,
        fx.policy,
        tx,
      )
    }
  let s =
    fn(a: Action, r: OutputReference, tx: Transaction) {
      lottery.spend(
        test_settings_policy,
        test_settings_token_name,
        fx.magic,
        fx.delay,
        None,
        a,
        r,
        tx,
      )
    }
  and {
    // Cancel and Seal are checked by the spend handler, never by the mint.
    !m(Cancel { payout_ix: 0 }, cancel_base()),
    !m(Seal { pot_ix: 0, shard_refs: [fx.shard_ref(0), fx.shard_ref(1)] }, seal_base()),
    // CreateDraw spends nothing at the script.
    !s(
      CreateDraw { seed_ref: fx.order_ref(), pot_ix: 0, shard_ixs: [1, 2] },
      fx.order_ref(),
      cancel_base(),
    ),
    // A spend execution for an out-ref that is not an input.
    !s(Cancel { payout_ix: 0 }, fx.ref(77, 0), cancel_base()),
  }
}

// ---------- Mint bound to its transition ----------

test mint_without_transition_sweep() {
  let fb = fill_base()
  let rb = refund_base()
  let id = t().draw_id
  sweep(
    fb,
    [
      // Receipt minted with no order or shard spent.
      fx.drop_input(fb, fx.order_ref())
        |> fx.drop_input(fx.shard_ref(0))
        |> fx.with_redeemers([Pair(Mint(fx.policy), fill_action(fx.order_ref(), fx.shard_ref(0), 0, 1))]),
      // Receipt burned with no shard spent.
      fx.drop_input(rb, fx.shard_ref(1))
        |> fx.drop_redeemer(Spend(fx.shard_ref(1))),
      // Pot and shard tokens burned with nothing spent at the script.
      fx.drop_input(reclaim_base(), fx.pot_ref())
        |> fx.drop_redeemer(Spend(fx.pot_ref())),
      fx.drop_input(close_base(), fx.shard_ref(0))
        |> fx.drop_redeemer(Spend(fx.shard_ref(0))),
      // Spends under another action: receipt minted beside a Refund spend.
      fx.all_redeemers(fb, refund_action(fx.receipt_ref(), 0, 1))
        |> fx.set_redeemer(Mint(fx.policy), fill_action(fx.order_ref(), fx.shard_ref(0), 0, 1)),
      // Receipt burned beside Fill spends.
      fx.set_redeemer(
        rb,
        Mint(fx.policy),
        fill_action(fx.order_ref(), fx.shard_ref(1), 0, 1),
      ),
      // Pot burned beside a Seal spend.
      fx.set_redeemer(
        reclaim_base(),
        Spend(fx.pot_ref()),
        as_data(Seal { pot_ix: 0, shard_refs: [fx.shard_ref(0), fx.shard_ref(1)] }),
      ),
      // Shard burned beside a Refund spend.
      fx.set_redeemer(
        close_base(),
        Spend(fx.shard_ref(0)),
        refund_action(fx.receipt_ref(), 0, 0),
      ),
      // Pot burned under the CloseShard action.
      fx.all_redeemers(reclaim_base(), as_data(CloseShard { payout_ix: 0 })),
      // A shard minted outside CreateDraw, beside a fill.
      fx.with_mint(fb, assets.add(fb.mint, fx.policy, encoding.shard_name(id, 2), 1)),
    ],
  )
}

// ---------- Output aliasing ----------

test payout_index_sweep() {
  let same_address_change =
    fn(tx: Transaction, to: Address) {
      fx.set_output(tx, 1, fx.payout(to, 7_000_000))
    }
  sweep(
    cancel_base(),
    [
      fx.all_redeemers(cancel_base(), as_data(Cancel { payout_ix: 5 })),
      fx.all_redeemers(
        same_address_change(cancel_base(), fx.owner()),
        as_data(Cancel { payout_ix: 1 }),
      ),
      fx.all_redeemers(refund_base(), refund_action(fx.receipt_ref(), 0, 7)),
      fx.all_redeemers(
        refund_base() |> fx.set_output(2, fx.payout(fx.recipient(), 7_000_000)),
        refund_action(fx.receipt_ref(), 0, 2),
      ),
      fx.all_redeemers(reclaim_base(), as_data(ReclaimPot { payout_ix: 4 })),
      fx.all_redeemers(
        same_address_change(reclaim_base(), t().creator),
        as_data(ReclaimPot { payout_ix: 1 }),
      ),
      fx.all_redeemers(
        same_address_change(close_base(), t().creator),
        as_data(CloseShard { payout_ix: 1 }),
      ),
    ],
  )
}

test combined_output_satisfies_neither() {
  let o = fx.order()
  let each = fx.order_funding(t(), o)
  // Two orders of one owner cancelled into one output holding both amounts.
  let two_cancels =
    fx.add_input(
      fx.cancel_tx(t(), o),
      Input { output_reference: fx.order_ref_2(), output: fx.order_output(t(), o) },
    )
      |> fx.set_output(0, fx.payout(fx.owner(), 2 * each))
      |> fx.with_redeemers(
          [
            Pair(Spend(fx.order_ref()), as_data(Cancel { payout_ix: 0 })),
            Pair(Spend(fx.order_ref_2()), as_data(Cancel { payout_ix: 0 })),
          ],
        )
  // Two refunds, one from each shard, into one payout of both amounts.
  let r0 = fx.Shard { ..fx.new_shard(t(), 0), sold: 3 }
  let r1 = refund_shard()
  let name0 = encoding.receipt_name(t().draw_id, 0, 0, 3)
  let name1 = encoding.receipt_name(t().draw_id, 1, 5, 3)
  let two_refunds =
    Transaction {
      ..refund_base(),
      inputs: [
        Input { output_reference: fx.shard_ref(0), output: fx.shard_output(t(), r0) },
        Input { output_reference: fx.shard_ref(1), output: fx.shard_output(t(), r1) },
        fx.receipt_input(t(), 0, 0, 3, fx.recipient()),
        Input {
          ..fx.receipt_input(t(), 1, 5, 3, fx.recipient()),
          output_reference: fx.ref(6, 1),
        },
      ],
      outputs: [
        fx.shard_output(t(), fx.Shard { ..r0, refunded: 3 }),
        fx.shard_output(t(), fx.Shard { ..r1, refunded: 3 }),
        fx.payout(fx.recipient(), 6 * t().ticket_price),
      ],
      mint: assets.from_asset(fx.policy, name0, -1)
        |> assets.add(fx.policy, name1, -1),
      redeemers: [
        Pair(Spend(fx.shard_ref(0)), refund_action(fx.receipt_ref(), 0, 2)),
        Pair(Spend(fx.shard_ref(1)), refund_action(fx.ref(6, 1), 1, 2)),
        Pair(Mint(fx.policy), refund_action(fx.receipt_ref(), 0, 2)),
      ],
    }
  sweep(cancel_base(), [two_cancels, two_refunds])
}

// ---------- Nothing else runs ----------

test other_script_input_rejected() {
  let foreign =
    Input {
      output_reference: fx.ref(88, 0),
      output: fx.payout(foreign_script_address(), 5_000_000),
    }
  let with_foreign =
    fn(tx: Transaction) {
      fx.add_input(tx, foreign)
        |> fn(x) {
            Transaction {
              ..x,
              redeemers: list.concat(x.redeemers, [Pair(Spend(fx.ref(88, 0)), as_data(Cancel { payout_ix: 0 }))]),
            }
          }
    }
  sweep(
    fill_base(),
    [
      with_foreign(fill_base()),
      with_foreign(cancel_base()),
      with_foreign(refund_base()),
      with_foreign(seal_base()),
      with_foreign(create_base()),
    ],
  ) && and {
    // Without the foreign script's redeemer, each checker still rejects.
    isolate(mint_only(_, fill_act()), fill_base(), [fx.add_input(fill_base(), foreign)]),
    isolate(mint_only(_, refund_act()), refund_base(), [fx.add_input(refund_base(), foreign)]),
    isolate(
      spend_only(_, fx.order_ref(), Cancel { payout_ix: 0 }),
      cancel_base(),
      [fx.add_input(cancel_base(), foreign)],
    ),
    isolate(
      mint_only(_, ReclaimPot { payout_ix: 0 }),
      reclaim_base(),
      [fx.add_input(reclaim_base(), foreign)],
    ),
    isolate(
      mint_only(_, CloseShard { payout_ix: 0 }),
      close_base(),
      [fx.add_input(close_base(), foreign)],
    ),
    isolate(
      spend_only(_, fx.pot_ref(), Seal { pot_ix: 0, shard_refs: [fx.shard_ref(0), fx.shard_ref(1)] }),
      seal_base(),
      [fx.add_input(seal_base(), foreign)],
    ),
  }
}

test other_purposes_rejected_sweep() {
  let cases =
    fn(tx: Transaction) {
      [
        Transaction { ..tx, withdrawals: [Pair(VerificationKey(fx.other_key), 0)] },
        Transaction {
          ..tx,
          certificates: [RetireStakePool { stake_pool: fx.other_key, at_epoch: 1 }],
        },
        Transaction {
          ..tx,
          votes: [
            Pair(
              StakePool(fx.other_key),
              [
                Pair(
                  GovernanceActionId {
                    transaction: fx.ref(9, 0).transaction_id,
                    proposal_procedure: 0,
                  },
                  Yes,
                ),
              ],
            ),
          ],
        },
        Transaction {
          ..tx,
          proposal_procedures: [
            ProposalProcedure {
              deposit: 100_000_000_000,
              return_address: VerificationKey(fx.other_key),
              governance_action: NicePoll,
            },
          ],
        },
      ]
    }
  sweep(
    fill_base(),
    list.concat(
      list.concat(cases(fill_base()), cases(cancel_base())),
      list.concat(
        list.concat(cases(create_base()), cases(refund_base())),
        list.concat(
          cases(reclaim_base()),
          list.concat(cases(close_base()), cases(seal_base())),
        ),
      ),
    ),
  )
}

// ---------- Cancel ----------

test cancel_ok() {
  run(cancel_base())
}

test cancel_ok_after_refund_window() {
  run(fx.with_range(cancel_base(), fx.from(fx.tr(t()) + 100 * fx.day)))
}

test cancel_ok_unfillable_orders_sweep() {
  let o = fx.order()
  let good = fx.order_output(t(), o)
  let unfillable =
    [
      fx.order_output(t(), fx.Order { ..o, qty: 0 }),
      fx.order_output(other_draw(), o),
      fx.add_lovelace(good, -1),
      fx.add_lovelace(good, 1),
      foreign_token(good),
    ]
  // Each returns its exact value to the owner.
  list.all(unfillable, fn(out) { run(fx.cancel_output_tx(out, fx.owner())) })
}

test cancel_rejects_sweep() {
  let base = cancel_base()
  let o = fx.order()
  sweep(
    base,
    [
      fx.with_signers(base, [fx.other_key]),
      fx.with_signers(base, []),
      fx.map_output(base, 0, fx.with_address(_, fx.key_address(fx.other_key))),
      fx.map_output(base, 0, fx.add_lovelace(_, -1)),
      // Two orders in one transaction, each paid in full.
      fx.add_input(
        base,
        Input { output_reference: fx.order_ref_2(), output: fx.order_output(t(), o) },
      )
        |> fx.with_redeemers(
            [
              Pair(Spend(fx.order_ref()), as_data(Cancel { payout_ix: 0 })),
              Pair(Spend(fx.order_ref_2()), as_data(Cancel { payout_ix: 2 })),
            ],
          )
        |> fn(tx) {
            Transaction {
              ..tx,
              outputs: list.concat(tx.outputs, [fx.payout(fx.owner(), fx.order_funding(t(), o))]),
            }
          },
      // A mint present: foreign, and of this policy.
      fx.with_mint(base, assets.from_asset(fx.foreign_policy, "x", 1)),
      fx.with_mint(base, assets.from_asset(fx.policy, "x", 1))
        |> fn(tx) {
            Transaction {
              ..tx,
              redeemers: list.concat(tx.redeemers, [Pair(Mint(fx.policy), as_data(Cancel { payout_ix: 0 }))]),
            }
          },
      // An order whose owner is unsupported has no role: unspendable.
      fx.cancel_output_tx(
        fx.order_output(t(), fx.Order { ..o, owner: pointer_address(fx.owner_key) }),
        pointer_address(fx.owner_key),
      ),
    ],
  ) && isolate(
    spend_only(_, fx.order_ref(), Cancel { payout_ix: 0 }),
    base,
    [
      // A second order spent, with no redeemer of its own.
      fx.add_input(
        base,
        Input { output_reference: fx.order_ref_2(), output: fx.order_output(t(), o) },
      ),
      // This policy mints in a Cancel.
      fx.with_mint(base, assets.from_asset(fx.policy, "x", 1)),
    ],
  )
}

// ---------- Refund ----------

test refund_ok() {
  run(refund_base())
}

test refund_rejects_before_tr() {
  sweep(refund_base(), [fx.with_range(refund_base(), fx.from(fx.tr(t()) - 1))])
}

test refund_rejects_receipt_sweep() {
  let base = refund_base()
  let s = refund_shard()
  let with_receipt =
    fn(name: ByteArray) {
      Transaction {
        ..base,
        inputs: [
          Input { output_reference: fx.shard_ref(1), output: fx.shard_output(t(), s) },
          Input {
            output_reference: fx.receipt_ref(),
            output: fx.payout(fx.recipient(), 1_700_000)
              |> fx.add_token(fx.policy, name, 1),
          },
        ],
        mint: assets.from_asset(fx.policy, name, -1),
      }
    }
  let id = t().draw_id
  sweep(
    base,
    [
      // Receipt of the other shard.
      with_receipt(encoding.receipt_name(id, 0, 5, 3)),
      // Receipt of another draw.
      with_receipt(encoding.receipt_name(other_draw().draw_id, 1, 5, 3)),
      // Wrong name length.
      with_receipt(#"00112233"),
      with_receipt(encoding.receipt_name(id, 1, 5, 3) |> bytearray.drop(1)),
      // Two receipts burned.
      Transaction {
        ..base,
        mint: assets.add(base.mint, fx.policy, encoding.receipt_name(id, 1, 0, 5), -1),
      },
      // No burn.
      fx.without_mint(base),
      // A receipt for zero tickets (unreachable from Fill).
      fx.refund_tx(t(), s, 5, 0),
    ],
  ) && isolate(
    mint_only(_, refund_act()),
    base,
    [
      // The receipt minted instead of burned.
      Transaction {
        ..base,
        mint: assets.from_asset(fx.policy, encoding.receipt_name(id, 1, 5, 3), 1),
      },
    ],
  )
}

test refund_rejects_payout_sweep() {
  let base = refund_base()
  let plain = fx.ref(66, 0)
  sweep(
    base,
    [
      fx.map_output(base, 1, fx.with_address(_, fx.key_address(fx.other_key))),
      fx.map_output(base, 1, fx.with_address(_, fx.key_address(fx.recipient_key))),
      fx.map_output(base, 1, fx.add_lovelace(_, -1)),
      fx.map_output(base, 1, fx.add_lovelace(_, 1)),
      fx.with_signers(base, []),
      fx.with_signers(base, [fx.other_key]),
      // receipt_ref names an input of the holder without the token.
      fx.add_input(
        base,
        Input { output_reference: plain, output: fx.payout(fx.recipient(), 3_000_000) },
      )
        |> fx.all_redeemers(refund_action(plain, 0, 1)),
      // receipt_ref at a script address.
      fx.map_input(base, fx.receipt_ref(), fx.with_address(_, foreign_script_address())),
    ],
  )
}

test refund_rejects_successor_sweep() {
  let base = refund_base()
  let s = refund_shard()
  let datum = fn(x: fx.Shard) { fx.map_output(base, 0, fx.with_datum(_, fx.shard_datum(t(), x))) }
  sweep(
    base,
    [
      datum(s),
      datum(fx.Shard { ..s, refunded: 2 }),
      datum(fx.Shard { ..s, refunded: 3, sold: 9 }),
      datum(fx.Shard { ..s, refunded: 3, acc: #"00" }),
      fx.map_output(base, 0, fx.add_lovelace(_, -1)),
      fx.map_output(base, 0, fx.add_lovelace(_, 1)),
      fx.map_output(base, 0, fx.with_address(_, script_with_stake())),
    ],
  )
}

test refund_rejects_exhausted_shard() {
  let s = refund_shard()
  sweep(
    refund_base(),
    [
      // 6 of 8 already refunded; 3 more would exceed what was sold.
      fx.refund_tx(t(), fx.Shard { ..s, refunded: 6 }, 5, 3),
      // The same range refunded twice: after the first, sold = refunded.
      fx.refund_tx(t(), fx.Shard { ..s, sold: 3, refunded: 3 }, 0, 3),
    ],
  )
}

// ---------- Reclaim and close ----------

test reclaim_ok_sweep() {
  list.all(
    [
      fx.reclaim_tx(t(), None),
      fx.reclaim_tx(t(), sealed_value()),
      fx.reclaim_tx(DrawTerms { ..t(), seed: 0 }, None),
      fx.reclaim_tx(DrawTerms { ..t(), seed: 0 }, sealed_value()),
    ],
    run,
  )
}

test reclaim_rejects_sweep() {
  let base = reclaim_base()
  sweep(
    base,
    [
      fx.with_range(base, fx.from(fx.tr(t()) - 1)),
      fx.with_signers(base, []),
      fx.with_signers(base, [fx.other_key]),
      fx.map_output(base, 0, fx.add_lovelace(_, -1)),
      fx.map_output(base, 0, fx.add_lovelace(_, 1)),
      fx.map_output(base, 0, fx.with_address(_, fx.key_address(fx.creator_key))),
      fx.without_mint(base),
    ],
  ) && isolate(
    mint_only(_, ReclaimPot { payout_ix: 0 }),
    base,
    [
      fx.with_mint(
        base,
        assets.add(base.mint, fx.policy, encoding.shard_name(t().draw_id, 0), -1),
      ),
    ],
  )
}

test close_shard_ok() {
  run(close_base())
}

test close_shard_rejects_sweep() {
  let base = close_base()
  sweep(
    base,
    [
      fx.with_range(base, fx.from(fx.tr(t()) - 1)),
      fx.with_signers(base, []),
      fx.map_output(base, 0, fx.add_lovelace(_, -1)),
      fx.map_output(base, 0, fx.add_lovelace(_, 1)),
      fx.map_output(base, 0, fx.with_address(_, fx.key_address(fx.other_key))),
      fx.without_mint(base),
      // Receipts outstanding: 4 sold, 3 refunded.
      fx.close_shard_tx(t(), fx.Shard { ..closable_shard(), refunded: 3 }),
    ],
  ) && isolate(
    mint_only(_, CloseShard { payout_ix: 0 }),
    base,
    [fx.with_mint(base, assets.add(base.mint, fx.policy, t().draw_id, -1))],
  )
}

// ---------- Time: the real 604,800,000 ms, ms and slot granularity ----------

test time_fill_close_minus_1ms_ok() {
  and {
    // Upper bound exclusive at close: last valid instant close - 1.
    run(fx.with_range(fill_base(), fx.range(fx.close - fx.day, fx.close))),
    run(
      fx.with_range(
        fill_base(),
        iv(Finite(fx.close - fx.day), True, Finite(fx.close - 1), True),
      ),
    ),
  }
}

test time_fill_at_close_rejected() {
  sweep(
    fill_base(),
    [
      fx.with_range(
        fill_base(),
        iv(Finite(fx.close - fx.day), True, Finite(fx.close), True),
      ),
      fx.with_range(fill_base(), fx.range(fx.close - fx.day, fx.close + 1)),
    ],
  )
}

test time_refund_tr_minus_1ms_rejected() {
  and {
    fx.tr(t()) == fx.close + 604_800_000,
    !run(fx.with_range(refund_base(), fx.from(fx.tr(t()) - 1))),
  }
}

test time_refund_at_tr_ok() {
  and {
    fx.tr(t()) == fx.close + 604_800_000,
    run(fx.with_range(refund_base(), fx.from(fx.tr(t())))),
  }
}

test time_slot_boundaries() {
  // One-second slots; close at slot C, so close = C * 1000.
  let slot = 1_000
  let tr = fx.tr(t())
  and {
    // Fill: invalid_hereafter = C passes, C + 1 fails.
    run(fx.with_range(fill_base(), fx.range(fx.close - fx.day, fx.close))),
    !run(fx.with_range(fill_base(), fx.range(fx.close - fx.day, fx.close + slot))),
    // Refund: invalid_before = slot(T_r) - 1 fails, slot(T_r) passes.
    !run(fx.with_range(refund_base(), fx.from(tr - slot))),
    run(fx.with_range(refund_base(), fx.from(tr))),
    // Seal: invalid_before = C - 1 fails, C passes.
    !run(fx.with_range(seal_base(), fx.from(fx.close - slot))),
    run(fx.with_range(seal_base(), fx.from(fx.close))),
  }
}

test time_bound_inclusivity_sweep() {
  let tr = fx.tr(t())
  let lo = Finite(fx.close - fx.day)
  let inf = PositiveInfinity
  let fill = fx.with_range(fill_base(), _)
  let refund = fx.with_range(refund_base(), _)
  let reclaim = fx.with_range(reclaim_base(), _)
  let close = fx.with_range(close_base(), _)
  let seal = fx.with_range(seal_base(), _)
  and {
    run(fill(iv(lo, True, Finite(fx.close - 1), True))),
    !run(fill(iv(lo, True, Finite(fx.close), True))),
    run(fill(iv(lo, True, Finite(fx.close), False))),
    !run(fill(iv(lo, True, Finite(fx.close + 1), False))),
    run(refund(iv(Finite(tr - 1), False, inf, True))),
    !run(refund(iv(Finite(tr - 2), False, inf, True))),
    run(refund(iv(Finite(tr), True, inf, True))),
    !run(refund(iv(Finite(tr - 1), True, inf, True))),
    run(reclaim(iv(Finite(tr - 1), False, inf, True))),
    !run(reclaim(iv(Finite(tr - 1), True, inf, True))),
    run(close(iv(Finite(tr - 1), False, inf, True))),
    !run(close(iv(Finite(tr - 1), True, inf, True))),
    run(seal(iv(Finite(fx.close - 1), False, inf, True))),
    !run(seal(iv(Finite(fx.close - 1), True, inf, True))),
  }
}

test time_missing_bounds_rejected_sweep() {
  let lo = Finite(fx.close - fx.day)
  sweep(
    fill_base(),
    [
      fx.with_range(fill_base(), iv(lo, True, PositiveInfinity, True)),
      fx.with_range(refund_base(), iv(NegativeInfinity, True, PositiveInfinity, True)),
      fx.with_range(reclaim_base(), iv(NegativeInfinity, True, PositiveInfinity, True)),
      fx.with_range(close_base(), iv(NegativeInfinity, True, PositiveInfinity, True)),
      fx.with_range(seal_base(), iv(NegativeInfinity, True, PositiveInfinity, True)),
      fx.with_range(create_base(), iv(NegativeInfinity, True, Finite(fx.close - fx.day), False)),
      fx.with_range(create_base(), iv(Finite(fx.close - 2 * fx.day), True, PositiveInfinity, True)),
    ],
  )
}

// ---------- Conservation ----------

/// One step of a seeded linear congruential generator (deterministic).
fn lcg(x: Int) -> Int {
  ( x * 1_103_515_245 + 12_345 ) % 2_147_483_648
}

type Ticket {
  index: Int,
  start: Int,
  qty: Int,
}

fn shard_lovelace(tx: Transaction) -> Int {
  when list.at(tx.outputs, 0) is {
    Some(o) -> assets.lovelace_of(o.value)
    None -> -1
  }
}

type Run {
  s0: fx.Shard,
  s1: fx.Shard,
  tickets: List<Ticket>,
  ok: Bool,
}

fn pick(r: Run, index: Int) -> fx.Shard {
  if index == 0 {
    r.s0
  } else {
    r.s1
  }
}

fn put(r: Run, s: fx.Shard) -> Run {
  if s.index == 0 {
    Run { ..r, s0: s }
  } else {
    Run { ..r, s1: s }
  }
}

/// Fill `n` orders of pseudo-random size on pseudo-random shards. Every step
/// must pass through the real handlers, its shard successor must hold exactly
/// deposit + price x (sold - refunded), and the same step with the successor
/// off by one lovelace must be rejected.
fn fill_steps(tt: DrawTerms, i: Int, n: Int, x: Int, r: Run) -> Run {
  if !r.ok || i >= n {
    r
  } else {
    let x1 = lcg(x)
    let x2 = lcg(x1)
    let index = x1 / 1024 % 2
    let qty = 1 + x2 / 1024 % 40
    let s = pick(r, index)
    let tx = fx.fill_tx(tt, fx.Order { ..fx.order(), qty: qty }, s)
    let step_ok =
      and {
        run(tx),
        shard_lovelace(tx) == tt.shard_deposit + tt.ticket_price * (
          s.sold + qty - s.refunded
        ),
        !run(fx.map_output(tx, 0, fx.add_lovelace(_, 1))),
        !run(fx.map_output(tx, 0, fx.add_lovelace(_, -1))),
      }
    let name = encoding.receipt_name(tt.draw_id, index, s.sold, qty)
    let next =
      fx.Shard {
        ..s,
        sold: s.sold + qty,
        acc: encoding.fill_acc(s.acc, name, fx.order_ref()),
      }
    let r2 =
      Run {
        ..put(r, next),
        tickets: [Ticket { index, start: s.sold, qty }, ..r.tickets],
        ok: step_ok,
      }
    fill_steps(tt, i + 1, n, x2, r2)
  }
}

/// Refund each receipt in `rest`, in order, with the same checks.
fn refund_steps(tt: DrawTerms, rest: List<Ticket>, r: Run) -> Run {
  when rest is {
    [] -> r
    [t1, ..more] -> {
      let s = pick(r, t1.index)
      let tx = fx.refund_tx(tt, s, t1.start, t1.qty)
      let step_ok =
        and {
          r.ok,
          run(tx),
          shard_lovelace(tx) == tt.shard_deposit + tt.ticket_price * (
            s.sold - s.refunded - t1.qty
          ),
          !run(fx.map_output(tx, 0, fx.add_lovelace(_, 1))),
        }
      refund_steps(
        tt,
        more,
        Run { ..put(r, fx.Shard { ..s, refunded: s.refunded + t1.qty }), ok: step_ok },
      )
    }
  }
}

/// Fill `n` orders, refund every receipt in a pseudo-random order, then close
/// both shards.
fn conservation_run(seed: Int, n: Int) -> Bool {
  let tt = t()
  let filled =
    fill_steps(
      tt,
      0,
      n,
      seed,
      Run { s0: fx.new_shard(tt, 0), s1: fx.new_shard(tt, 1), tickets: [], ok: True },
    )
  // Pseudo-random refund order: rotate the receipt list by a seeded amount.
  let k = lcg(seed) / 1024 % ( list.length(filled.tickets) + 1 )
  let order = list.concat(list.drop(filled.tickets, k), list.take(filled.tickets, k))
  let done = refund_steps(tt, order, filled)
  and {
    filled.ok,
    done.ok,
    done.s0.sold == done.s0.refunded,
    done.s1.sold == done.s1.refunded,
    done.s0.sold + done.s1.sold == list.foldl(
      filled.tickets,
      0,
      fn(x, acc) { acc + x.qty },
    ),
    run(fx.close_shard_tx(tt, done.s0)),
    run(fx.close_shard_tx(tt, done.s1)),
  }
}

test prop_conservation_fill_refund() {
  // Deterministic pseudo-random sweep (seeded LCG), not a fuzzer: four
  // sequences of six fills and six refunds each.
  list.all([7, 1_234, 99_991, 2_024_120], fn(seed) { conservation_run(seed, 6) })
}

// ---------- Feature: seal ----------

test seal_ok() {
  run(seal_base())
}

test seal_ok_any_input_order() {
  let base = seal_base()
  let reversed = Transaction { ..base, reference_inputs: list.reverse(base.reference_inputs) }
  let root = fx.root_of(t(), seal_s0(), seal_s1())
  and {
    run(reversed),
    // The recorded root is the same either way, and equals the canonical root.
    list.at(reversed.outputs, 0) == Some(fx.pot_output(t(), Some(Sealed { root, total: 8 }))),
    // Inputs listed in a different order in the transaction body.
    run(Transaction { ..base, inputs: list.reverse(base.inputs) }),
  }
}

test seal_rejects_before_close() {
  sweep(seal_base(), [fx.with_range(seal_base(), fx.from(fx.close - 1))])
}

test seal_rejects_shard_sweep() {
  let base = seal_base()
  let s1_in =
    Input { output_reference: fx.shard_ref(1), output: fx.shard_output(t(), seal_s1()) }
  let s0_in =
    Input { output_reference: fx.shard_ref(0), output: fx.shard_output(t(), seal_s0()) }
  let other =
    Input {
      output_reference: fx.shard_ref(1),
      output: fx.shard_output(other_draw(), fx.Shard { ..fx.new_shard(other_draw(), 1), sold: 5 }),
    }
  let tokenless =
    Input {
      ..s1_in,
      output: Output { ..s1_in.output, value: assets.from_lovelace(assets.lovelace_of(s1_in.output.value)) },
    }
  let seal_action =
    fn(r0, r1) { as_data(Seal { pot_ix: 0, shard_refs: [r0, r1] }) }
  sweep(
    base,
    [
      // Missing: shard 1 closed (not referenced).
      Transaction { ..base, reference_inputs: [s0_in] },
      // Duplicated.
      fx.all_redeemers(base, seal_action(fx.shard_ref(0), fx.shard_ref(0))),
      Transaction { ..base, reference_inputs: [s0_in, s0_in] },
      // Shards named in the wrong order.
      fx.all_redeemers(base, seal_action(fx.shard_ref(1), fx.shard_ref(0))),
      // Shard 1 of another draw.
      Transaction { ..base, reference_inputs: [s0_in, other] },
      // Tokenless lookalike.
      Transaction { ..base, reference_inputs: [s0_in, tokenless] },
      // Spent instead of referenced.
      Transaction {
        ..base,
        reference_inputs: [s0_in],
        inputs: list.concat(base.inputs, [s1_in]),
        redeemers: list.concat(
          base.redeemers,
          [Pair(Spend(fx.shard_ref(1)), seal_action(fx.shard_ref(0), fx.shard_ref(1)))],
        ),
      },
    ],
  ) && {
    // Each case below records the root its referenced states give, so only
    // the condition named rejects it.
    let other_s0 = fx.Shard { ..fx.new_shard(other_draw(), 0), sold: 3 }
    let other_s1 = fx.Shard { ..fx.new_shard(other_draw(), 1), sold: 5 }
    let at = fn(r, o) { Input { output_reference: r, output: o } }
    let t3 = DrawTerms { ..t(), k: 3 }
    sweep(
      base,
      [
        // Shard 1 of another draw.
        Transaction {
          ..fx.seal_tx(t(), seal_s0(), other_s1),
          reference_inputs: [
            s0_in,
            at(fx.shard_ref(1), fx.shard_output(other_draw(), other_s1)),
          ],
        },
        // Shard 0 of another draw.
        Transaction {
          ..fx.seal_tx(t(), other_s0, seal_s1()),
          reference_inputs: [
            at(fx.shard_ref(0), fx.shard_output(other_draw(), other_s0)),
            s1_in,
          ],
        },
        // Terms with k = 3 throughout (unreachable from CreateDraw).
        fx.seal_tx(
          t3,
          fx.Shard { ..fx.new_shard(t3, 0), sold: 3 },
          fx.Shard { ..fx.new_shard(t3, 1), sold: 5 },
        ),
        // Shard 1 named twice, root recorded over it twice.
        Transaction { ..fx.seal_tx(t(), seal_s1(), seal_s1()), reference_inputs: [s1_in] }
          |> fx.all_redeemers(seal_action(fx.shard_ref(1), fx.shard_ref(1))),
        // Shards named in the wrong order, root recorded in that order.
        Transaction {
          ..fx.seal_tx(t(), seal_s1(), seal_s0()),
          reference_inputs: [s0_in, s1_in],
        }
          |> fx.all_redeemers(seal_action(fx.shard_ref(1), fx.shard_ref(0))),
        // A shard lookalike at a key address, holding the token.
        Transaction {
          ..base,
          reference_inputs: [
            s0_in,
            Input {
              ..s1_in,
              output: fx.with_address(s1_in.output, fx.key_address(fx.other_key)),
            },
          ],
        },
      ],
    )
  } && isolate(
    spend_only(_, fx.pot_ref(), Seal { pot_ix: 0, shard_refs: [fx.shard_ref(0), fx.shard_ref(1)] }),
    base,
    [
      // A second script input, with no redeemer of its own.
      fx.add_input(base, s1_in),
      // This policy mints in a Seal.
      fx.with_mint(base, assets.from_asset(fx.policy, "x", 1)),
    ],
  )
}

test seal_rejects_already_sealed() {
  let base = seal_base()
  sweep(
    base,
    [fx.map_input(base, fx.pot_ref(), fn(_) { fx.pot_output(t(), sealed_value()) })],
  )
}

test seal_rejects_pot_output_sweep() {
  let base = seal_base()
  let root = fx.root_of(t(), seal_s0(), seal_s1())
  let sealed_as = fn(s) { fx.map_output(base, 0, fx.with_datum(_, fx.pot_datum(t(), Some(s)))) }
  sweep(
    base,
    [
      fx.map_output(base, 0, fx.add_lovelace(_, 1)),
      fx.map_output(base, 0, fx.add_lovelace(_, -1)),
      sealed_as(Sealed { root: #"00", total: 8 }),
      sealed_as(Sealed { root, total: 9 }),
      sealed_as(Sealed { root: fx.root_of(t(), seal_s1(), seal_s0()), total: 8 }),
      fx.map_output(base, 0, fx.with_datum(_, fx.pot_datum(t(), None))),
      fx.map_output(base, 0, fx.with_address(_, script_with_stake())),
    ],
  )
}

test exits_ok_sealed_and_unsealed() {
  // Exits never read the seal: reclaim passes either way; refund and close
  // do not involve the pot at all.
  and {
    run(fx.reclaim_tx(t(), None)),
    run(fx.reclaim_tx(t(), sealed_value())),
    run(refund_base()),
    run(close_base()),
    // Once a shard is closed the seal is no longer possible.
    !run(Transaction { ..seal_base(), reference_inputs: [list.at(seal_base().reference_inputs, 0) |> option_unwrap] }),
  }
}

fn option_unwrap(o: Option<Input>) -> Input {
  expect Some(i) = o
  i
}
