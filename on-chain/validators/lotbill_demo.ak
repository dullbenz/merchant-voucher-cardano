// LotBill closed demo, TEST-ADA ONLY (lib/lotbill3/demo.ak). Applied with the
// demo_gate hash, the network magic, the sale window and the two deadlines.
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use lotbill3/demo.{Action, Config, SpendAction}

validator lotbill_demo(config: Config) {
  mint(action: Action, p: PolicyId, tx: Transaction) {
    demo.mint_handler(config, action, p, tx)
  }

  spend(_d: Option<Data>, action: SpendAction, r: OutputReference, tx: Transaction) {
    demo.spend_handler(action, r, tx)
  }

  else(_) {
    fail
  }
}
