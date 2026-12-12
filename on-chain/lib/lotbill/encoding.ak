//// Identities, token names, accumulators and the canonical transcript root
//// (spec/lottery.md, "Assets" and "Canonical transcript"). Every preimage is
//// an explicit concatenation of fixed-width fields and ASCII domain tags, so
//// no hash depends on the CBOR encoding of structured data. Known-answer
//// vectors: spec/vectors/hashes.json.

use aiken/crypto.{blake2b_256}
use aiken/primitive/bytearray
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}
use lotbill/constants

/// `n` as a `width`-byte big-endian unsigned integer. The builtin fails rather
/// than truncate when `n` does not fit; callers check ranges first.
pub fn be(n: Int, width: Int) -> ByteArray {
  bytearray.from_int_big_endian(n, width)
}

/// First 24 bytes of blake2b_256(seed_tx_id ‖ be4(seed_output_index)).
pub fn draw_id_of(seed: OutputReference) -> ByteArray {
  blake2b_256(bytearray.concat(seed.transaction_id, be(seed.output_index, 4)))
    |> bytearray.take(constants.pot_name_length)
}

/// Shard token name: draw_id ‖ be1(index).
pub fn shard_name(draw_id: ByteArray, index: Int) -> AssetName {
  bytearray.concat(draw_id, be(index, 1))
}

/// Receipt token name: draw_id ‖ be1(index) ‖ be4(start) ‖ be3(qty).
pub fn receipt_name(
  draw_id: ByteArray,
  index: Int,
  start: Int,
  qty: Int,
) -> AssetName {
  draw_id
    |> bytearray.concat(be(index, 1))
    |> bytearray.concat(be(start, 4))
    |> bytearray.concat(be(qty, 3))
}

/// A parsed receipt name.
pub type ReceiptId {
  draw_id: ByteArray,
  index: Int,
  start: Int,
  qty: Int,
}

/// Parse a 32-byte receipt name into its fixed-width fields; None for any
/// other length. Fixed-width big-endian parsing is a bijection, so re-encoding
/// the result gives back `name`.
pub fn parse_receipt(name: AssetName) -> Option<ReceiptId> {
  if bytearray.length(name) == constants.receipt_name_length {
    let draw_id = bytearray.take(name, 24)
    let index = bytearray.drop(name, 24) |> bytearray.take(1)
    let start = bytearray.drop(name, 25) |> bytearray.take(4)
    let qty = bytearray.drop(name, 29)
    Some(
      ReceiptId {
        draw_id,
        index: bytearray.to_int_big_endian(index),
        start: bytearray.to_int_big_endian(start),
        qty: bytearray.to_int_big_endian(qty),
      },
    )
  } else {
    None
  }
}

/// Initial accumulator of shard `index`.
pub fn acc0(
  network_magic: Int,
  policy: PolicyId,
  draw_id: ByteArray,
  index: Int,
) -> ByteArray {
  "LOTBILL/v1/shard"
    |> bytearray.concat(be(network_magic, 4))
    |> bytearray.concat(policy)
    |> bytearray.concat(draw_id)
    |> bytearray.concat(be(index, 1))
    |> blake2b_256
}

/// Accumulator after a fill: blake2b_256(acc ‖ receipt_name ‖ order_tx_id ‖ be4(order_index)).
pub fn fill_acc(
  acc: ByteArray,
  name: AssetName,
  order_ref: OutputReference,
) -> ByteArray {
  acc
    |> bytearray.concat(name)
    |> bytearray.concat(order_ref.transaction_id)
    |> bytearray.concat(be(order_ref.output_index, 4))
    |> blake2b_256
}

/// One shard's contribution to the transcript, in index order.
pub type ShardState {
  index: Int,
  acc: ByteArray,
  sold: Int,
}

/// R = blake2b_256("LOTBILL/v1/transcript" ‖ be4(magic) ‖ policy ‖ draw_id ‖ be1(k)
///                 ‖ for each shard in index order: be1(i) ‖ acc[i] ‖ be4(sold[i])).
pub fn transcript_root(
  network_magic: Int,
  policy: PolicyId,
  draw_id: ByteArray,
  shards: List<ShardState>,
) -> ByteArray {
  let header =
    "LOTBILL/v1/transcript"
      |> bytearray.concat(be(network_magic, 4))
      |> bytearray.concat(policy)
      |> bytearray.concat(draw_id)
      |> bytearray.concat(be(list_length(shards), 1))
  shards
    |> foldl_bytes(
        header,
        fn(s, acc) {
          acc
            |> bytearray.concat(be(s.index, 1))
            |> bytearray.concat(s.acc)
            |> bytearray.concat(be(s.sold, 4))
        },
      )
    |> blake2b_256
}

fn list_length(xs: List<a>) -> Int {
  when xs is {
    [] -> 0
    [_, ..rest] -> 1 + list_length(rest)
  }
}

fn foldl_bytes(
  xs: List<a>,
  zero: ByteArray,
  with: fn(a, ByteArray) -> ByteArray,
) -> ByteArray {
  when xs is {
    [] -> zero
    [x, ..rest] -> foldl_bytes(rest, with(x, zero), with)
  }
}
