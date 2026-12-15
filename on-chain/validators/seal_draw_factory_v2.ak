// SealDraw V2 factory, TEST-ADA, Preprod only (lib/seal_draw/v2.ak,
// spec/seal-draw-v2.md). Applied with the bootstrap out-ref only. Its single
// token is minted once and can never be spent: Create only references it.
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use seal_draw/v2

validator seal_draw_factory_v2(boot: OutputReference) {
  mint(_redeemer: Data, f: PolicyId, tx: Transaction) {
    v2.bootstrap(boot, f, tx)
  }

  spend(_d: Option<Data>, _redeemer: Data, _r: OutputReference, _tx: Transaction) {
    fail
  }

  else(_) {
    fail
  }
}
