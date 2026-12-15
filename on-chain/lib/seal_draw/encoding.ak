//// SealDraw V3 encodings (spec/sealdraw-v3.md). Every preimage is an explicit
//// concatenation of fixed-width fields and an ASCII tag under the SEALDRAW/v3
//// domain, so no value can be confused with one from an earlier release. The
//// VDF discriminant and challenge prime follow chiavdf (lib/seal_draw/chia),
//// bound to the draw through the transcript root.

use aiken/crypto.{blake2b_224, blake2b_256}
use aiken/primitive/bytearray
use cardano/transaction.{OutputReference}
use seal_draw/form.{be}

/// draw_id = first 24 bytes of blake2b_256("SEALDRAW/v3/draw" ‖ seed tx id ‖ be4(ix)).
pub fn draw_id_of(seed: OutputReference) -> ByteArray {
  "SEALDRAW/v3/draw"
    |> bytearray.concat(seed.transaction_id)
    |> bytearray.concat(be(seed.output_index, 4))
    |> blake2b_256
    |> bytearray.take(24)
}

/// Node token: draw_id ‖ be2(1) (26 bytes). The pilot has one node.
pub fn node_name(draw_id: ByteArray) -> ByteArray {
  bytearray.concat(draw_id, be(1, 2))
}

/// Receipt: draw_id ‖ be2(1) ‖ be3(start) ‖ be3(1) (32 bytes), one ticket each.
pub fn receipt_name(draw_id: ByteArray, start: Int) -> ByteArray {
  draw_id
    |> bytearray.concat(be(1, 2))
    |> bytearray.concat(be(start, 3))
    |> bytearray.concat(be(1, 3))
}

/// The ticket index of a receipt of this draw, if `name` is one.
pub fn receipt_index(draw_id: ByteArray, name: ByteArray) -> Option<Int> {
  if bytearray.length(name) == 32 && bytearray.take(name, 26) == node_name(
    draw_id,
  ) && bytearray.drop(name, 29) == be(1, 3) {
    Some(
      bytearray.to_int_big_endian(bytearray.drop(name, 26) |> bytearray.take(3)),
    )
  } else {
    None
  }
}

/// Verify-state token (28 bytes), named by the anchor its Begin spent.
pub fn verify_name(p: ByteArray, draw_id: ByteArray, anchor: OutputReference) {
  "SEALDRAW/v3/verify"
    |> bytearray.concat(p)
    |> bytearray.concat(draw_id)
    |> bytearray.concat(anchor.transaction_id)
    |> bytearray.concat(be(anchor.output_index, 4))
    |> blake2b_224
}

/// acc0 = blake2b_256("SEALDRAW/v3/node0" ‖ be4(magic) ‖ policy ‖ draw_id).
pub fn acc0(magic: Int, p: ByteArray, draw_id: ByteArray) -> ByteArray {
  "SEALDRAW/v3/node0"
    |> bytearray.concat(be(magic, 4))
    |> bytearray.concat(p)
    |> bytearray.concat(draw_id)
    |> blake2b_256
}

/// Fill: acc' = blake2b_256("SEALDRAW/v3/fill" ‖ acc ‖ receipt ‖ order tx id ‖ be4(ix)).
pub fn fill_acc(acc: ByteArray, receipt: ByteArray, order: OutputReference) {
  "SEALDRAW/v3/fill"
    |> bytearray.concat(acc)
    |> bytearray.concat(receipt)
    |> bytearray.concat(order.transaction_id)
    |> bytearray.concat(be(order.output_index, 4))
    |> blake2b_256
}

/// Contribution: acc' = blake2b_256("SEALDRAW/v3/seal" ‖ acc ‖ nonce (32 bytes)).
pub fn seal_acc(acc: ByteArray, nonce: ByteArray) -> ByteArray {
  "SEALDRAW/v3/seal"
    |> bytearray.concat(acc)
    |> bytearray.concat(nonce)
    |> blake2b_256
}

/// Frozen node digest: blake2b_256("SEALDRAW/v3/node" ‖ acc ‖ be4(sold) ‖ be4(contributions)).
pub fn node_digest(acc: ByteArray, sold: Int, contributions: Int) -> ByteArray {
  "SEALDRAW/v3/node"
    |> bytearray.concat(acc)
    |> bytearray.concat(be(sold, 4))
    |> bytearray.concat(be(contributions, 4))
    |> blake2b_256
}

/// root = blake2b_256("SEALDRAW/v3/transcript" ‖ be4(magic) ‖ policy ‖ draw_id ‖ digest ‖ be4(total)).
pub fn transcript_root(
  magic: Int,
  p: ByteArray,
  draw_id: ByteArray,
  digest: ByteArray,
  total: Int,
) -> ByteArray {
  "SEALDRAW/v3/transcript"
    |> bytearray.concat(be(magic, 4))
    |> bytearray.concat(p)
    |> bytearray.concat(draw_id)
    |> bytearray.concat(digest)
    |> bytearray.concat(be(total, 4))
    |> blake2b_256
}

/// w = int(blake2b_256("SEALDRAW/v3/winner" ‖ root ‖ BQFC(y))) mod total.
pub fn winner_index(root: ByteArray, y_ser: ByteArray, total: Int) -> Int {
  let h = "SEALDRAW/v3/winner"
    |> bytearray.concat(root)
    |> bytearray.concat(y_ser)
    |> blake2b_256
  bytearray.to_int_big_endian(h) % total
}
