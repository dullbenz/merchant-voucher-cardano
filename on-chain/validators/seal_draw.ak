// SealDraw V3 draw validator (lib/seal_draw/draw.ak, spec/sealdraw-v3.md).
// Applied with the factory hash, the Settings NFT, the network magic, the
// release timing and the verifier's hash.
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use seal_draw/draw.{Action, Config, SpendAction}

validator seal_draw(config: Config) {
  mint(action: Action, p: PolicyId, tx: Transaction) {
    draw.mint_handler(config, action, p, tx)
  }

  spend(
    _d: Option<Data>,
    action: SpendAction,
    r: OutputReference,
    tx: Transaction,
  ) {
    draw.spend_handler(config, action, r, tx)
  }

  else(_) {
    fail
  }
}
