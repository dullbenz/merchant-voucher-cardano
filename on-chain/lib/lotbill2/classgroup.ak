//// Piece A: certified class-group operations (spec/settle.md, section 8).
//// Certificates arrive as Data from the redeemer; piece A defines their
//// shape. The contract calls only these signatures.

use aiken/math
use aiken/option
use lotbill2/encoding2.{Form}

/// Canonical representatives of an authenticated negative prime discriminant.
pub fn is_reduced(d: Int, f: Form) -> Bool {
  let a = f.a
  let b = f.b
  let numerator = b * b - d
  and {
    d < 0,
    a > 0,
    -a < b,
    b <= a,
    numerator % ( 4 * a ) == 0,
    numerator >= 4 * a * a,
    numerator != 4 * a * a || b >= 0,
  }
}

pub type Certificate {
  scale: Int,
  raw_b: Int,
  u: Int,
  v: Int,
}

/// Inputs are canonical at the checkpoint boundary. In the ideal basis
/// (a, (b+sqrt(D))/2), all four product generators must lie in scale
/// times the proposed raw ideal. Equality follows from equal lattice indices.
/// The final two divisibilities recover the integral second column of a
/// determinant-one substitution whose first column is (u,v).
pub fn certified_product(
  d: Int,
  left: Form,
  right: Form,
  out: Form,
  cert: Certificate,
) -> Bool {
  let Certificate { scale, raw_b, u, v } = cert
  if scale <= 0 || !is_reduced(d, out) {
    False
  } else {
    let a = left.a / scale * ( right.a / scale )
    if a <= 0 {
      False
    } else {
      let den = 4 * a
      let cn = raw_b * raw_b - d
      let c = cn / den
      let m = 2 * a * scale
      let h = 2 * a * u + raw_b * v
      let k = raw_b * u + 2 * c * v
      and {
        left.a % scale == 0,
        right.a % scale == 0,
        ( left.b + right.b ) % ( 2 * scale ) == 0,
        cn % den == 0,
        left.a * ( right.b - raw_b ) % m == 0,
        right.a * ( left.b - raw_b ) % m == 0,
        ( left.b * right.b + d - ( left.b + right.b ) * raw_b ) % ( 2 * m ) == 0,
        u * h + v * k == 2 * out.a,
        ( u * out.b - k ) % ( 2 * out.a ) == 0,
        ( v * out.b + h ) % ( 2 * out.a ) == 0,
      }
    }
  }
}

/// The state of the joint exponentiation pi^ell * x^r.
pub type ExpState {
  acc: Form,
  bit: Int,
}

pub type Operation {
  output: Form,
  witness: Certificate,
}

pub fn exp_init(_d: Int) -> ExpState {
  ExpState { acc: Form { a: 1, b: 1 }, bit: 263 }
}

fn take_product(
  d: Int,
  acc: Form,
  base: Form,
  ops: List<Operation>,
) -> Option<(Form, List<Operation>)> {
  when ops is {
    [op, ..rest] ->
      if certified_product(d, acc, base, op.output, op.witness) {
        Some((op.output, rest))
      } else {
        None
      }
    [] -> None
  }
}

fn advance(
  d: Int,
  ell: Int,
  r: Int,
  x: Form,
  proof: Form,
  state: ExpState,
  n: Int,
  divisor: Int,
  ops: List<Operation>,
) -> Option<ExpState> {
  if n == 0 {
    if ops == [] {
      Some(state)
    } else {
      None
    }
  } else {
    option.and_then(
      take_product(d, state.acc, state.acc, ops),
      fn(s) {
        let (squared, rest) = s
        let p = if ell / divisor % 2 == 1 {
          take_product(d, squared, proof, rest)
        } else {
          Some(s)
        }
        option.and_then(
          p,
          fn(pair) {
            let (partial, rest) = pair
            let q = if r / divisor % 2 == 1 {
              take_product(d, partial, x, rest)
            } else {
              Some(pair)
            }
            option.and_then(
              q,
              fn(result) {
                let (acc, remaining) = result
                advance(
                  d,
                  ell,
                  r,
                  x,
                  proof,
                  ExpState { acc, bit: state.bit - 1 },
                  n - 1,
                  divisor / 2,
                  remaining,
                )
              },
            )
          },
        )
      },
    )
  }
}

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
  if and {
    n > 0,
    n <= state.bit + 1,
    state.bit <= 263,
    ell >= math.pow2(263),
    ell < math.pow2(264),
    r >= 0,
    r < ell,
    is_reduced(d, x),
    is_reduced(d, proof),
    is_reduced(d, state.acc),
  } {
    if certs is ops: List<Operation> {
      advance(d, ell, r, x, proof, state, n, math.pow2(state.bit), ops)
    } else {
      None
    }
  } else {
    None
  }
}

pub fn exp_done(state: ExpState, y: Form) -> Bool {
  state.bit == -1 && state.acc == y
}
