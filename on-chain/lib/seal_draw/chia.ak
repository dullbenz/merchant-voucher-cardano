//// The chiavdf 1.2.4 derivations SealDraw V3 verifies on chain
//// (spec/sealdraw-v3.md, section 6), so that proofs from chiavdf's native
//// prover are accepted. Reference implementation and cross-checks against
//// chiavdf: off-chain/vdf/chia_compat.py and chia_compat_test.py.
////
//// - HashPrime(seed, n, mask): the seed is a big-endian counter of its own
////   width. Each candidate increments it and hashes it with SHA-256 until n
////   bits are collected; the mask bits and bit 0 are then set.
//// - BQFC: chiavdf's 100-byte compressed serialization of a reduced form.

use aiken/builtin
use aiken/crypto.{sha2_256}
use aiken/math
use aiken/primitive/bytearray
use seal_draw/form.{Form}

/// Serialized size of every form (BQFC_FORM_SIZE for 1024-bit discriminants).
pub const form_size = 100

/// BQFC of the generator form (2, 1): the "is generator" flag, then zeros.
pub const generator_bqfc =
  #"08000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"

/// The raw (unmasked) value of HashPrime candidate `i` (0-based) for a seed
/// of `width` bytes, `hashes` SHA-256 blocks per candidate and `bits` output
/// bits (a multiple of 8, at most 256 × hashes).
pub fn hash_prime_raw(
  seed: ByteArray,
  width: Int,
  hashes: Int,
  bits: Int,
  i: Int,
) -> Int {
  let modulus = math.pow2(8 * width)
  let base = bytearray.to_int_big_endian(seed) + i * hashes
  let block = fn(j) {
    sha2_256(bytearray.from_int_big_endian(( base + j ) % modulus, width))
  }
  let blob = collect(block, 1, hashes, #"")
  bytearray.to_int_big_endian(bytearray.take(blob, bits / 8))
}

fn collect(
  block: fn(Int) -> ByteArray,
  j: Int,
  last: Int,
  acc: ByteArray,
) -> ByteArray {
  if j > last {
    acc
  } else {
    collect(block, j + 1, last, bytearray.concat(acc, block(j)))
  }
}

// ---------- BQFC serialization ----------

/// ⌊√n⌋ for n ≥ 0 (Newton's method from a power of two above the root).
pub fn isqrt(n: Int) -> Int {
  if n < 2 {
    n
  } else {
    let start = math.pow2(
      4 * bytearray.length(builtin.integer_to_bytearray(True, 0, n)),
    )
    newton(n, start)
  }
}

fn newton(n: Int, x: Int) -> Int {
  let y = ( x + n / x ) / 2
  if y >= x {
    x
  } else {
    newton(n, y)
  }
}

/// Flint's mpz_xgcd_partial, as chiavdf uses it: Euclid's algorithm on
/// (r2, r1) with cofactors (co2, co1) from (0, −1), stopping once r1 ≤ bound.
/// Returns co1. Inputs are non-negative here, so the final sign fix-up of
/// the C code (for a negative r2) never applies.
fn xgcd_partial(r2: Int, r1: Int, co2: Int, co1: Int, bound: Int) -> Int {
  if r1 == 0 || r1 <= bound {
    co1
  } else {
    let q = r2 / r1
    xgcd_partial(r1, r2 - q * r1, co1, co2 - q * co1, bound)
  }
}

fn gcd(a: Int, b: Int) -> Int {
  if b == 0 {
    a
  } else {
    gcd(b, a % b)
  }
}

/// Bytes needed to write n ≥ 1.
fn byte_length(n: Int) -> Int {
  bytearray.length(builtin.integer_to_bytearray(True, 0, n))
}

/// chiavdf's bqfc_serialize for a reduced form with a 1024-bit discriminant,
/// except chiavdf's three special encodings (identity, generator, b = a),
/// which this function does not produce. A VDF output is one of those only
/// with negligible probability (it is fixed by the transcript, not chosen);
/// such a draw cannot verify and refunds.
pub fn bqfc(f: Form) -> ByteArray {
  let a = f.a
  let sign = f.b < 0
  let b = if sign {
    -f.b
  } else {
    f.b
  }
  let t = -xgcd_partial(a, b, 0, -1, isqrt(a))
  let g = gcd(
    a,
    if t < 0 {
      -t
    } else {
      t
    },
  )
  let a2 = a / g
  let b0 = if g == 1 {
    0
  } else {
    b / a2
  }
  let gs = byte_length(g) - 1
  let flags = if sign {
    1
  } else {
    0
  } + if t < 0 {
    2
  } else {
    0
  }
  let le = fn(n, size) {
    builtin.integer_to_bytearray(
      False,
      size,
      if n < 0 {
        -n
      } else {
        n
      },
    )
  }
  builtin.integer_to_bytearray(True, 2, flags * 256 + gs)
    |> bytearray.concat(le(a2, 64 - gs))
    |> bytearray.concat(le(t / g, 32 - gs))
    |> bytearray.concat(le(g, gs + 1))
    |> bytearray.concat(le(b0, gs + 1))
}
