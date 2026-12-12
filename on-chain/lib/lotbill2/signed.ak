//// Signed joint exponent step for the devnet-only settle replay (spec/settle.md).
use aiken/math
use lotbill2/classgroup.{Operation, certified_product, is_reduced}
use lotbill2/encoding2.{Form}

pub type Remaining {
  acc: Form, bit: Int, ell_left: Int, r_left: Int,
}

fn inverse(d: Int, f: Form) -> Form {
  if f.a == f.b || 4*f.a*f.a == f.b*f.b - d { f }
  else { Form { ..f, b: -f.b } }
}

fn choose(d: Int, x: Form, proof: Form, both: Form, diff: Form, code: Int) -> Form {
  when code is {
    0 -> inverse(d,both)
    1 -> inverse(d,proof)
    2 -> inverse(d,diff)
    3 -> inverse(d,x)
    5 -> x
    6 -> diff
    7 -> proof
    8 -> both
    _ -> fail
  }
}

fn multiply(d: Int,a: Form,b: Form,ops: List<Operation>) -> (Form,List<Operation>) {
  expect [op,..rest]=ops
  expect certified_product(d,a,b,op.output,op.witness)
  (op.output,rest)
}

fn walk(d: Int,x: Form,proof: Form,both: Form,diff: Form,acc: Form,bit: Int,divisor: Int,
  left: Int,right: Int,codes: List<Int>,ops: List<Operation>) -> Remaining {
  when codes is {
    [] -> {
      expect ops==[] && (bit>=0 || left==0 && right==0)
      Remaining(acc,bit,left,right)
    }
    [code,..tail] -> {
      expect bit>=0 && code>=0 && code<=8
      let (square,after_square)=multiply(d,acc,acc,ops)
      let (next,after)=if code==4 { (square,after_square) } else {
        multiply(d,square,choose(d,x,proof,both,diff,code),after_square)
      }
      walk(d,x,proof,both,diff,next,bit-1,divisor/2,left-(code/3-1)*divisor,right-(code%3-1)*divisor,tail,after)
    }
  }
}

pub fn signed_step(d: Int, ell: Int, r: Int, proof: Form, state: Remaining, table: Option<(Form,Form)>, hints: Data) -> (Remaining,(Form,Form)) {
  let x=Form(2,1)
  expect (codes,ops): (List<Int>,List<Operation>) = hints
  expect codes!=[] && state.bit<=264 && state.bit>=0
  expect is_reduced(d,x) && is_reduced(d,proof) && is_reduced(d,state.acc)
  expect state.bit!=264 || state.ell_left==ell && state.r_left==r && state.acc==Form(1,1)
  // The input is authenticated by the unique Verify state. Only the initial
  // exponent phase has no table. Each output commits to the exact same pair.
  let (both,diff,rest)=when table is {
    None -> {
      expect state.bit==264
      let (a,after_both)=multiply(d,x,proof,ops)
      let (b,after_diff)=multiply(d,inverse(d,x),proof,after_both)
      (a,b,after_diff)
    }
    Some((a,b)) -> {
      expect state.bit<264
      (a,b,ops)
    }
  }
  let next=walk(d,x,proof,both,diff,state.acc,state.bit,math.pow2(state.bit),state.ell_left,state.r_left,codes,rest)
  (next,(both,diff))
}

