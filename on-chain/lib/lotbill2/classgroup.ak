//// Piece A: certified class-group operations (spec/settle.md, section 8).
//// Certificates arrive as Data from the redeemer; piece A defines their
//// shape. The contract calls only these signatures.

use lotbill2/encoding2.{Form}

/// f is a reduced form of discriminant d (d < 0, d = 1 mod 4 or 0 mod 4 as per spec).
pub fn is_reduced(d: Int, f: Form) -> Bool {
  todo @"piece A"
}

/// The state of the joint exponentiation pi^ell * x^r.
pub type ExpState {
  acc: Form,
  bit: Int,
}

/// The initial state (identity, bit = top bit index of ell and r).
pub fn exp_init(d: Int) -> ExpState {
  todo @"piece A"
}

/// Process `n` bits starting at state.bit using the supplied certificates.
/// None if any certificate fails.
pub fn exp_chunk(
  d: Int,
  ell: Int,
  r: Int,
  x: Form,
  proof: Form,
  state: ExpState,
  n: Int,
  certs: Data,
) -> Option<ExpState> {
  todo @"piece A"
}

/// The state is complete and its accumulator equals y.
pub fn exp_done(state: ExpState, y: Form) -> Bool {
  todo @"piece A"
}
