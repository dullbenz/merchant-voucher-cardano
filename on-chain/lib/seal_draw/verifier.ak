//// The SealDraw V3 verifier (spec/sealdraw-v3.md, section 6): a withdrawal
//// script that checks every verification step in its transaction. For each
//// input spent with `Progress(step)`, the output at `step.output_index` must
//// carry the input's Verify state with the phase `advance` computes. The
//// draw script requires this script's withdrawal for every step and checks
//// that only the phase changed, so the VDF arithmetic lives here and the draw
//// script stays small.

use aiken/collection/list
use cardano/transaction.{InlineDatum, Spend, Transaction, find_input}
use seal_draw/draw.{Progress, SpendAction, Verify, advance}

pub fn check(tx: Transaction) -> Bool {
  list.all(
    tx.redeemers,
    fn(entry) {
      let Pair(purpose, redeemer) = entry
      when purpose is {
        Spend(r) ->
          if redeemer is Progress(step): SpendAction {
            expect Some(input) = find_input(tx.inputs, r)
            expect InlineDatum(data) = input.output.datum
            expect old: Verify = data
            expect Some(out) = list.at(tx.outputs, step.output_index)
            expect InlineDatum(next) = out.datum
            expect new: Verify = next
            new == Verify { ..old, phase: advance(old, step) }
          } else {
            True
          }
        _ -> True
      }
    },
  )
}
