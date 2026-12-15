// SealDraw V3 factory (lib/seal_draw/draw.ak, spec/sealdraw-v3.md). Applied
// with the bootstrap out-ref only. Its single token is minted once and can
// never be spent: Create only references it.
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use seal_draw/draw

validator seal_draw_factory(boot: OutputReference) {
  mint(_redeemer: Data, f: PolicyId, tx: Transaction) {
    draw.bootstrap(boot, f, tx)
  }

  spend(
    _d: Option<Data>,
    _redeemer: Data,
    _r: OutputReference,
    _tx: Transaction,
  ) {
    fail
  }

  else(_) {
    fail
  }
}
