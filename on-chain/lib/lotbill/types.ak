//// Data types of the LotBill escrow (spec/lottery.md, "Datums" and "Redeemer").
//// The Plutus data encoding of these types is part of the off-chain contract:
//// constructor order and field order must not change without updating the spec,
//// the minimum-ADA measurement and the off-chain encoders.

use cardano/address.{Address}
use cardano/transaction.{OutputReference}

/// Immutable draw terms, copied into the pot, both shards and every order.
pub type DrawTerms {
  draw_id: ByteArray,
  creator: Address,
  k: Int,
  ticket_price: Int,
  close_time: Int,
  seed: Int,
  pot_deposit: Int,
  shard_deposit: Int,
}

/// The canonical transcript root recorded by Seal.
pub type Sealed {
  root: ByteArray,
  total: Int,
}

/// Every inline datum at the script address is one of these.
pub type LotDatum {
  PotDatum { terms: DrawTerms, sealed: Option<Sealed> }
  ShardDatum {
    terms: DrawTerms,
    index: Int,
    sold: Int,
    refunded: Int,
    acc: ByteArray,
  }
  OrderDatum {
    terms: DrawTerms,
    qty: Int,
    max_filler_fee: Int,
    receipt_lovelace: Int,
    owner: Address,
    recipient: Address,
  }
}

/// The one redeemer type of both handlers. Every redeemer of a LotBill
/// transaction must be this script's and equal the same Action.
/// There is deliberately no settlement or payout action.
pub type Action {
  CreateDraw { seed_ref: OutputReference, pot_ix: Int, shard_ixs: List<Int> }
  Fill {
    order_ref: OutputReference,
    shard_ref: OutputReference,
    shard_ix: Int,
    receipt_ix: Int,
  }
  Cancel { payout_ix: Int }
  Seal { pot_ix: Int, shard_refs: List<OutputReference> }
  Refund { receipt_ref: OutputReference, shard_ix: Int, payout_ix: Int }
  ReclaimPot { payout_ix: Int }
  CloseShard { payout_ix: Int }
}
