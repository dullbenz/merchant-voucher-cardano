//// Benchmark only. Each checkpoint proves the product x * proof again,
//// then uses it for coincident set bits. Counts include the table entry.

use aiken/math
use aiken/option
use lotbill2/classgroup.{ExpState, Operation, certified_product, is_reduced}
use lotbill2/encoding2.{Form}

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
  both: Form,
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
        let lbit = ell / divisor % 2
        let rbit = r / divisor % 2
        let next = if lbit + rbit == 0 {
          Some(s)
        } else {
          let base = if lbit == 0 {
            x
          } else if rbit == 0 {
            proof
          } else {
            both
          }
          take_product(d, squared, base, rest)
        }
        option.and_then(
          next,
          fn(pair) {
            let (acc, remaining) = pair
            advance(
              d,
              ell,
              r,
              x,
              proof,
              both,
              ExpState { acc, bit: state.bit - 1 },
              n - 1,
              divisor / 2,
              remaining,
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
      option.and_then(
        take_product(d, x, proof, ops),
        fn(pair) {
          let (both, remaining) = pair
          advance(
            d,
            ell,
            r,
            x,
            proof,
            both,
            state,
            n,
            math.pow2(state.bit),
            remaining,
          )
        },
      )
    } else {
      None
    }
  } else {
    None
  }
}
