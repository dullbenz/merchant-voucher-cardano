//// TEST ADA ONLY. Separate local devnet variant with an optional seal window.
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use lotbill2/settle.{Action}
use lotbill4/seal.{Spend}

validator lotbill_seal {
  mint(action: Action, p: PolicyId, tx: Transaction) {
    settle.mint_handler(action, p, tx)
  }

  spend(_datum: Option<Data>, action: Spend, r: OutputReference, tx: Transaction) {
    seal.spend(action, r, tx)
  }

  else(_) {
    fail
  }
}
