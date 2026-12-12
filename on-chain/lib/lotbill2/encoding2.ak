//// Shared, fixed encodings of the test-only settle design (spec/settle.md,
//// sections 3, 6.1 and 6.2). Every preimage is an explicit concatenation of
//// fixed-width fields and ASCII tags. Changing anything here changes every
//// piece: only the integrator edits this file.

use aiken/crypto.{blake2b_256}
use aiken/primitive/bytearray

pub const max_level = 9

pub const max_node = 1023

/// A reduced binary quadratic form (a, b) of discriminant D; c = (b^2 - D) / 4a.
pub type Form {
  a: Int,
  b: Int,
}

pub fn be(n: Int, width: Int) -> ByteArray {
  bytearray.from_int_big_endian(n, width)
}

/// Pot token: draw_id (24 bytes).
pub fn pot_name(draw_id: ByteArray) -> ByteArray {
  draw_id
}

/// Node token: draw_id ‖ be2(h) (26 bytes).
pub fn node_name(draw_id: ByteArray, h: Int) -> ByteArray {
  bytearray.concat(draw_id, be(h, 2))
}

/// Verify-state token: draw_id ‖ "V" ‖ instance (29 bytes).
pub fn verify_name(draw_id: ByteArray, instance: ByteArray) -> ByteArray {
  draw_id |> bytearray.concat("V") |> bytearray.concat(bytearray.take(instance, 4))
}

/// Receipt: draw_id ‖ be2(h) ‖ be3(start) ‖ be3(qty) (32 bytes).
pub fn receipt_name(draw_id: ByteArray, h: Int, start: Int, qty: Int) -> ByteArray {
  draw_id
    |> bytearray.concat(be(h, 2))
    |> bytearray.concat(be(start, 3))
    |> bytearray.concat(be(qty, 3))
}

pub type Receipt2 {
  draw_id: ByteArray,
  node: Int,
  start: Int,
  qty: Int,
}

pub fn parse_receipt(name: ByteArray) -> Option<Receipt2> {
  if bytearray.length(name) == 32 {
    let field = fn(from: Int, n: Int) { bytearray.drop(name, from) |> bytearray.take(n) |> bytearray.to_int_big_endian }
    Some(Receipt2 { draw_id: bytearray.take(name, 24), node: field(24, 2), start: field(26, 3), qty: field(29, 3) })
  } else {
    None
  }
}

/// acc0(h) = blake2b_256("LOTBILL/v2/node0" ‖ be4(magic) ‖ policy ‖ draw_id ‖ be2(h)).
pub fn acc0(magic: Int, policy: ByteArray, draw_id: ByteArray, h: Int) -> ByteArray {
  "LOTBILL/v2/node0"
    |> bytearray.concat(be(magic, 4))
    |> bytearray.concat(policy)
    |> bytearray.concat(draw_id)
    |> bytearray.concat(be(h, 2))
    |> blake2b_256
}

/// acc' = blake2b_256(acc ‖ receipt_name ‖ order_tx_id ‖ be4(order_ix)), as v1.
pub fn fill_acc(acc: ByteArray, receipt: ByteArray, order_tx: ByteArray, order_ix: Int) -> ByteArray {
  acc
    |> bytearray.concat(receipt)
    |> bytearray.concat(order_tx)
    |> bytearray.concat(be(order_ix, 4))
    |> blake2b_256
}

/// child(c): the digest and ticket count of an existing merged child, or
/// 32 zero bytes and be4(0) when the child does not exist.
pub fn child_part(child: Option<(ByteArray, Int)>) -> ByteArray {
  when child is {
    Some((digest, count)) -> bytearray.concat(digest, be(count, 4))
    None -> bytearray.concat(#"0000000000000000000000000000000000000000000000000000000000000000", be(0, 4))
  }
}

/// digest(h) = blake2b_256("LOTBILL/v2/node" ‖ be2(h) ‖ acc ‖ be4(sold) ‖ child(2h) ‖ child(2h+1)).
pub fn node_digest(
  h: Int,
  acc: ByteArray,
  sold: Int,
  left: Option<(ByteArray, Int)>,
  right: Option<(ByteArray, Int)>,
) -> ByteArray {
  "LOTBILL/v2/node"
    |> bytearray.concat(be(h, 2))
    |> bytearray.concat(acc)
    |> bytearray.concat(be(sold, 4))
    |> bytearray.concat(child_part(left))
    |> bytearray.concat(child_part(right))
    |> blake2b_256
}

/// root = blake2b_256("LOTBILL/v2/transcript" ‖ be4(magic) ‖ policy ‖ draw_id ‖ digest(1) ‖ be4(total)).
pub fn transcript_root(magic: Int, policy: ByteArray, draw_id: ByteArray, digest1: ByteArray, total: Int) -> ByteArray {
  "LOTBILL/v2/transcript"
    |> bytearray.concat(be(magic, 4))
    |> bytearray.concat(policy)
    |> bytearray.concat(draw_id)
    |> bytearray.concat(digest1)
    |> bytearray.concat(be(total, 4))
    |> blake2b_256
}

/// ser(f): be65(a) ‖ sign(b) ‖ be65(|b|); a > 0 for a reduced form.
pub fn ser_form(f: Form) -> ByteArray {
  let sign = if f.b < 0 { #"01" } else { #"00" }
  let mag = if f.b < 0 { 0 - f.b } else { f.b }
  be(f.a, 65) |> bytearray.concat(sign) |> bytearray.concat(be(mag, 65))
}

/// w = int(blake2b_256("LOTBILL/v2/winner" ‖ root ‖ ser(y))) mod total.
pub fn winner_index(root: ByteArray, y: Form, total: Int) -> Int {
  let h = "LOTBILL/v2/winner" |> bytearray.concat(root) |> bytearray.concat(ser_form(y)) |> blake2b_256
  bytearray.to_int_big_endian(h) % total
}
