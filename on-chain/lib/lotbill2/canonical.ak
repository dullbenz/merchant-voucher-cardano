//// Piece B: canonical discriminant D and challenge prime ell
//// (spec/settle.md, section 7). The contract calls only these signatures.

use lotbill2/encoding2.{Form}

/// cand(i) for the discriminant prime p (D = -p).
pub fn disc_candidate(root: ByteArray, i: Int) -> Int {
  todo @"piece B"
}

/// cand(j) for ell from x and y.
pub fn ell_candidate(x: Form, y: Form, j: Int) -> Int {
  todo @"piece B"
}

/// n is composite, shown by `witness` (a small factor or an MR witness base).
pub fn composite(n: Int, witness: Data) -> Bool {
  todo @"piece B"
}

/// Miller-Rabin round k on n with the hash-derived base; True if n passes.
pub fn mr_round(n: Int, k: Int) -> Bool {
  todo @"piece B"
}

/// The fixed generator form for discriminant d.
pub fn generator(d: Int) -> Form {
  todo @"piece B"
}

/// r = 2^t mod ell.
pub fn exponent_r(t: Int, ell: Int) -> Int {
  todo @"piece B"
}
