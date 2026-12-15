//// Shared primitives of the SealDraw encodings: binary quadratic forms and
//// width-checked big-endian integers.

use aiken/primitive/bytearray

/// A reduced binary quadratic form (a, b) of discriminant D; c = (b^2 - D) / 4a.
pub type Form {
  a: Int,
  b: Int,
}

/// Big-endian bytes of `n` in exactly `width` bytes; fails if it does not fit.
pub fn be(n: Int, width: Int) -> ByteArray {
  bytearray.from_int_big_endian(n, width)
}
