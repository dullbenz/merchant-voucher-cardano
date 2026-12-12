//// TEST-ONLY, DEVNET-ONLY settle/payout validator (spec/settle.md,
//// "Bounded devnet replay"). Separate from, and never used by, the
//// refund-only `lottery` validator. Logic: lib/lotbill2/settle.ak.

use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use lotbill2/settle.{Action, SpendAction}

validator lotbill_settle {
  mint(action: Action, p: PolicyId, tx: Transaction) {
    settle.mint_handler(action, p, tx)
  }

  spend(
    _datum: Option<Data>,
    action: SpendAction,
    r: OutputReference,
    tx: Transaction,
  ) {
    settle.spend_handler(action, r, tx)
  }

  else(_) {
    fail
  }
}
