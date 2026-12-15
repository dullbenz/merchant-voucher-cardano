//// Test-only helpers: out-refs, key addresses and validity ranges as the
//// ledger presents them. Nothing here is compiled into a validator.

use aiken/interval.{Finite, Interval, IntervalBound, PositiveInfinity}
use aiken/primitive/bytearray
use cardano/address.{Address}
use cardano/transaction.{OutputReference, ValidityRange}

/// A distinct out-ref per `n`.
pub fn ref(n: Int, ix: Int) -> OutputReference {
  OutputReference {
    transaction_id: bytearray.from_int_big_endian(n, 32),
    output_index: ix,
  }
}

pub fn key_address(key: ByteArray) -> Address {
  address.from_verification_key(key)
}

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
