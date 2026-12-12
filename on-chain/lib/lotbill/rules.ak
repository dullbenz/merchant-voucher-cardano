//// The rule of each action and the two handlers (spec/lottery.md,
//// "Binding rules" and "Actions"). The validator in validators/lottery.ak
//// calls `mint_handler` and `spend_handler` and nothing else.
////
//// Checker per action: the mint handler for CreateDraw, Fill, Refund,
//// ReclaimPot and CloseShard; the spend handler for Cancel and Seal. Other
//// spend executions delegate: they check their own input's role and that the
//// mint redeemer equals their own, so they cannot pass unless the checker runs.

use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, OutputReference, Transaction,
}
use lotbill/checks.{
  add_lovelace, distinct_indexes, ends_before, find_input, mint_is,
  nothing_else, output_is, redeemers_agree, role_of, script_inputs,
  script_inputs_are, signed_by, starts_at_or_after, state_address, supported,
}
use lotbill/constants
use lotbill/encoding.{ShardState}
use lotbill/types.{
  Action, Cancel, CloseShard, CreateDraw, DrawTerms, Fill, LotDatum, OrderDatum,
  PotDatum, ReclaimPot, Refund, Seal, Sealed, ShardDatum,
}
use protocol_settings

/// The validator's parameters.
pub type Config {
  settings_policy: PolicyId,
  settings_token_name: ByteArray,
  network_magic: Int,
  refund_delay_ms: Int,
}

// ---------- Handlers ----------

pub fn mint_handler(
  config: Config,
  action: Action,
  policy: PolicyId,
  tx: Transaction,
) -> Bool {
  let action_data: Data = action
  when action is {
    CreateDraw { seed_ref, pot_ix, shard_ixs } ->
      create_rule(config, policy, tx, action_data, seed_ref, pot_ix, shard_ixs)
    Fill { order_ref, shard_ref, shard_ix, receipt_ix } ->
      fill_rule(
        config,
        policy,
        tx,
        action_data,
        order_ref,
        shard_ref,
        shard_ix,
        receipt_ix,
      )
    Refund { receipt_ref, shard_ix, payout_ix } ->
      refund_rule(
        config,
        policy,
        tx,
        action_data,
        receipt_ref,
        shard_ix,
        payout_ix,
      )
    ReclaimPot { payout_ix } ->
      reclaim_rule(config, policy, tx, action_data, payout_ix)
    CloseShard { payout_ix } ->
      close_shard_rule(config, policy, tx, action_data, payout_ix)
    Cancel { .. } -> False
    Seal { .. } -> False
  }
}

pub fn spend_handler(
  config: Config,
  action: Action,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  when find_input(tx.inputs, own_ref) is {
    Some(own) ->
      when own.output.address.payment_credential is {
        Script(policy) -> {
          let action_data: Data = action
          let role = role_of(own.output, policy)
          // A delegating spend passes only if the checker (the mint handler)
          // runs with the same action: this policy must mint or burn, and
          // its redeemer must equal this one.
          let delegates =
            fn(role_ok: Bool) {
              and {
                role_ok,
                checks.mint_redeemer(tx, policy) == Some(action_data),
                !dict.is_empty(assets.tokens(tx.mint, policy)),
              }
            }
          when action is {
            Fill { order_ref, shard_ref, .. } ->
              delegates(
                if own_ref == order_ref {
                  is_order(role)
                } else if own_ref == shard_ref {
                  is_shard(role)
                } else {
                  False
                },
              )
            Refund { .. } -> delegates(is_shard(role))
            ReclaimPot { .. } -> delegates(is_pot(role))
            CloseShard { .. } -> delegates(is_shard(role))
            Cancel { payout_ix } ->
              cancel_rule(policy, tx, action_data, own, role, payout_ix)
            Seal { pot_ix, shard_refs } ->
              seal_rule(
                config,
                policy,
                tx,
                action_data,
                own,
                role,
                pot_ix,
                shard_refs,
              )
            CreateDraw { .. } -> False
          }
        }
        _ -> False
      }
    None -> False
  }
}

fn is_pot(role: Option<LotDatum>) -> Bool {
  when role is {
    Some(PotDatum { .. }) -> True
    _ -> False
  }
}

fn is_shard(role: Option<LotDatum>) -> Bool {
  when role is {
    Some(ShardDatum { .. }) -> True
    _ -> False
  }
}

fn is_order(role: Option<LotDatum>) -> Bool {
  when role is {
    Some(OrderDatum { .. }) -> True
    _ -> False
  }
}

// ---------- CreateDraw ----------

fn create_rule(
  config: Config,
  policy: PolicyId,
  tx: Transaction,
  action: Data,
  seed_ref: OutputReference,
  pot_ix: Int,
  shard_ixs: List<Int>,
) -> Bool {
  when shard_ixs is {
    [s0, s1] ->
      when list.at(tx.outputs, pot_ix) is {
        Some(pot_out) ->
          when pot_out.datum is {
            InlineDatum(data) ->
              if data is PotDatum { terms, sealed: None }: LotDatum {
                let params =
                  protocol_settings.read(
                    tx,
                    config.settings_policy,
                    config.settings_token_name,
                  )
                let draw_id = encoding.draw_id_of(seed_ref)
                let min_sale = max(constants.hard_min_sale_ms, params.min_sale_ms)
                let max_sale = min(constants.hard_max_sale_ms, params.max_sale_ms)
                and {
                  !params.pause_new_draws,
                  list.any(tx.inputs, fn(i) { i.output_reference == seed_ref }),
                  script_inputs(tx, policy) == [],
                  terms.draw_id == draw_id,
                  terms_ok(terms, params.min_ticket_price),
                  terms.close_time % constants.close_align_ms == 0,
                  sale_window_ok(tx, terms.close_time, min_sale, max_sale),
                  distinct_indexes([pot_ix, s0, s1]),
                  mint_is(
                    tx,
                    [
                      (policy, draw_id, 1),
                      (policy, encoding.shard_name(draw_id, 0), 1),
                      (policy, encoding.shard_name(draw_id, 1), 1),
                    ],
                  ),
                  output_is(
                    tx,
                    pot_ix,
                    state_address(policy),
                    assets.from_lovelace(terms.pot_deposit + terms.seed)
                      |> assets.add(policy, draw_id, 1),
                    InlineDatum(PotDatum { terms, sealed: None }),
                  ),
                  new_shard_ok(config, policy, tx, terms, s0, 0),
                  new_shard_ok(config, policy, tx, terms, s1, 1),
                  nothing_else(tx, policy),
                  redeemers_agree(tx, policy, action, []),
                }
              } else {
                False
              }
            _ -> False
          }
        None -> False
      }
    _ -> False
  }
}

fn terms_ok(terms: DrawTerms, settings_min_price: Int) -> Bool {
  and {
    terms.k == constants.shards_per_draw,
    terms.ticket_price >= max(constants.min_ticket_price, settings_min_price),
    terms.ticket_price <= constants.max_ticket_price,
    terms.seed >= 0,
    terms.pot_deposit >= constants.min_pot_deposit,
    terms.shard_deposit >= constants.min_shard_deposit,
    supported(terms.creator),
  }
}

fn sale_window_ok(
  tx: Transaction,
  close_time: Int,
  min_sale: Int,
  max_sale: Int,
) -> Bool {
  when (checks.earliest(tx.validity_range), checks.latest(tx.validity_range)) is {
    (Some(e), Some(l)) -> close_time - l >= min_sale && close_time - e <= max_sale
    _ -> False
  }
}

fn new_shard_ok(
  config: Config,
  policy: PolicyId,
  tx: Transaction,
  terms: DrawTerms,
  ix: Int,
  index: Int,
) -> Bool {
  let acc =
    encoding.acc0(config.network_magic, policy, terms.draw_id, index)
  output_is(
    tx,
    ix,
    state_address(policy),
    assets.from_lovelace(terms.shard_deposit)
      |> assets.add(policy, encoding.shard_name(terms.draw_id, index), 1),
    InlineDatum(ShardDatum { terms, index, sold: 0, refunded: 0, acc }),
  )
}

// ---------- Fill ----------

fn fill_rule(
  _config: Config,
  policy: PolicyId,
  tx: Transaction,
  action: Data,
  order_ref: OutputReference,
  shard_ref: OutputReference,
  shard_ix: Int,
  receipt_ix: Int,
) -> Bool {
  when (find_input(tx.inputs, order_ref), find_input(tx.inputs, shard_ref)) is {
    (Some(order_in), Some(shard_in)) ->
      when
        (role_of(order_in.output, policy), role_of(shard_in.output, policy))
      is {
        (
          Some(OrderDatum {
            terms: order_terms,
            qty,
            max_filler_fee,
            receipt_lovelace,
            recipient,
            ..
          }),
          Some(ShardDatum { terms, index, sold, refunded, acc }),
        ) -> {
          let price = terms.ticket_price
          and {
            script_inputs_are(tx, policy, [order_ref, shard_ref]),
            order_terms == terms,
            qty >= 1,
            qty <= constants.max_qty_per_order,
            max_filler_fee >= 0,
            receipt_lovelace >= constants.min_receipt_lovelace,
            supported(recipient),
            order_in.output.value == assets.from_lovelace(
              qty * price + receipt_lovelace + max_filler_fee,
            ),
            sold >= 0,
            sold + qty <= constants.max_tickets_per_shard,
            ends_before(tx.validity_range, terms.close_time),
            distinct_indexes([shard_ix, receipt_ix]),
            {
              let name = encoding.receipt_name(terms.draw_id, index, sold, qty)
              and {
                mint_is(tx, [(policy, name, 1)]),
                output_is(
                  tx,
                  shard_ix,
                  shard_in.output.address,
                  add_lovelace(shard_in.output.value, qty * price),
                  InlineDatum(
                    ShardDatum {
                      terms,
                      index,
                      sold: sold + qty,
                      refunded,
                      acc: encoding.fill_acc(acc, name, order_ref),
                    },
                  ),
                ),
                output_is(
                  tx,
                  receipt_ix,
                  recipient,
                  assets.from_lovelace(receipt_lovelace)
                    |> assets.add(policy, name, 1),
                  NoDatum,
                ),
              }
            },
            nothing_else(tx, policy),
            redeemers_agree(tx, policy, action, [order_ref, shard_ref]),
          }
        }
        _ -> False
      }
    _ -> False
  }
}

// ---------- Cancel ----------

fn cancel_rule(
  policy: PolicyId,
  tx: Transaction,
  action: Data,
  own: Input,
  role: Option<LotDatum>,
  payout_ix: Int,
) -> Bool {
  when role is {
    Some(OrderDatum { owner, .. }) -> and {
        script_inputs_are(tx, policy, [own.output_reference]),
        mint_is(tx, []),
        signed_by(tx, owner),
        output_is(tx, payout_ix, owner, own.output.value, NoDatum),
        nothing_else(tx, policy),
        redeemers_agree(tx, policy, action, [own.output_reference]),
      }
    _ -> False
  }
}

// ---------- Seal ----------

fn seal_rule(
  config: Config,
  policy: PolicyId,
  tx: Transaction,
  action: Data,
  own: Input,
  role: Option<LotDatum>,
  pot_ix: Int,
  shard_refs: List<OutputReference>,
) -> Bool {
  when (role, shard_refs) is {
    (Some(PotDatum { terms, sealed: None }), [r0, r1]) ->
      when (referenced_shard(tx, policy, r0), referenced_shard(tx, policy, r1)) is {
        (
          Some(ShardDatum { terms: t0, index: 0, sold: sold0, acc: acc0, .. }),
          Some(ShardDatum { terms: t1, index: 1, sold: sold1, acc: acc1, .. }),
        ) -> {
          let root =
            encoding.transcript_root(
              config.network_magic,
              policy,
              terms.draw_id,
              [
                ShardState { index: 0, acc: acc0, sold: sold0 },
                ShardState { index: 1, acc: acc1, sold: sold1 },
              ],
            )
          and {
            t0 == terms,
            t1 == terms,
            terms.k == constants.shards_per_draw,
            script_inputs_are(tx, policy, [own.output_reference]),
            mint_is(tx, []),
            starts_at_or_after(tx.validity_range, terms.close_time),
            output_is(
              tx,
              pot_ix,
              own.output.address,
              own.output.value,
              InlineDatum(
                PotDatum {
                  terms,
                  sealed: Some(Sealed { root, total: sold0 + sold1 }),
                },
              ),
            ),
            nothing_else(tx, policy),
            redeemers_agree(tx, policy, action, [own.output_reference]),
          }
        }
        _ -> False
      }
    _ -> False
  }
}

/// A reference input at this script with the Shard role.
fn referenced_shard(
  tx: Transaction,
  policy: PolicyId,
  ref: OutputReference,
) -> Option<LotDatum> {
  when find_input(tx.reference_inputs, ref) is {
    Some(i) ->
      if i.output.address.payment_credential == Script(policy) {
        when role_of(i.output, policy) is {
          Some(d) ->
            when d is {
              ShardDatum { .. } -> Some(d)
              _ -> None
            }
          None -> None
        }
      } else {
        None
      }
    None -> None
  }
}

// ---------- Refund ----------

fn refund_rule(
  config: Config,
  policy: PolicyId,
  tx: Transaction,
  action: Data,
  receipt_ref: OutputReference,
  shard_ix: Int,
  payout_ix: Int,
) -> Bool {
  when script_inputs(tx, policy) is {
    [shard_in] ->
      when (role_of(shard_in.output, policy), checks.minted(tx)) is {
        (
          Some(ShardDatum { terms, index, sold, refunded, acc }),
          [(p, name, -1)],
        ) ->
          when
            (encoding.parse_receipt(name), find_input(tx.inputs, receipt_ref))
          is {
            (Some(receipt), Some(holder)) -> {
              let amount = receipt.qty * terms.ticket_price
              and {
                p == policy,
                receipt.draw_id == terms.draw_id,
                receipt.index == index,
                receipt.qty >= 1,
                refunded + receipt.qty <= sold,
                starts_at_or_after(
                  tx.validity_range,
                  terms.close_time + config.refund_delay_ms,
                ),
                signed_by(tx, holder.output.address),
                assets.quantity_of(holder.output.value, policy, name) == 1,
                distinct_indexes([shard_ix, payout_ix]),
                output_is(
                  tx,
                  payout_ix,
                  holder.output.address,
                  assets.from_lovelace(amount),
                  NoDatum,
                ),
                output_is(
                  tx,
                  shard_ix,
                  shard_in.output.address,
                  add_lovelace(shard_in.output.value, -amount),
                  InlineDatum(
                    ShardDatum {
                      terms,
                      index,
                      sold,
                      refunded: refunded + receipt.qty,
                      acc,
                    },
                  ),
                ),
                nothing_else(tx, policy),
                redeemers_agree(
                  tx,
                  policy,
                  action,
                  [shard_in.output_reference],
                ),
              }
            }
            _ -> False
          }
        _ -> False
      }
    _ -> False
  }
}

// ---------- ReclaimPot ----------

fn reclaim_rule(
  config: Config,
  policy: PolicyId,
  tx: Transaction,
  action: Data,
  payout_ix: Int,
) -> Bool {
  when script_inputs(tx, policy) is {
    [pot_in] ->
      when role_of(pot_in.output, policy) is {
        Some(PotDatum { terms, .. }) -> and {
            starts_at_or_after(
              tx.validity_range,
              terms.close_time + config.refund_delay_ms,
            ),
            signed_by(tx, terms.creator),
            mint_is(tx, [(policy, terms.draw_id, -1)]),
            output_is(
              tx,
              payout_ix,
              terms.creator,
              assets.from_lovelace(assets.lovelace_of(pot_in.output.value)),
              NoDatum,
            ),
            nothing_else(tx, policy),
            redeemers_agree(tx, policy, action, [pot_in.output_reference]),
          }
        _ -> False
      }
    _ -> False
  }
}

// ---------- CloseShard ----------

fn close_shard_rule(
  config: Config,
  policy: PolicyId,
  tx: Transaction,
  action: Data,
  payout_ix: Int,
) -> Bool {
  when script_inputs(tx, policy) is {
    [shard_in] ->
      when role_of(shard_in.output, policy) is {
        Some(ShardDatum { terms, index, sold, refunded, .. }) -> and {
            refunded == sold,
            starts_at_or_after(
              tx.validity_range,
              terms.close_time + config.refund_delay_ms,
            ),
            signed_by(tx, terms.creator),
            mint_is(tx, [(policy, encoding.shard_name(terms.draw_id, index), -1)]),
            output_is(
              tx,
              payout_ix,
              terms.creator,
              assets.from_lovelace(assets.lovelace_of(shard_in.output.value)),
              NoDatum,
            ),
            nothing_else(tx, policy),
            redeemers_agree(tx, policy, action, [shard_in.output_reference]),
          }
        _ -> False
      }
    _ -> False
  }
}

// ---------- Small helpers ----------

fn max(a: Int, b: Int) -> Int {
  if a >= b {
    a
  } else {
    b
  }
}

fn min(a: Int, b: Int) -> Int {
  if a <= b {
    a
  } else {
    b
  }
}

