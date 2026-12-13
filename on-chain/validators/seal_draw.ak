// SealDraw pilot draw validator, TEST-ADA, Preprod only (lib/seal_draw/draw.ak,
// spec/seal-draw-pilot.md). Applied with the factory hash, the Settings NFT
// and network magic 1.
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use seal_draw/draw.{Action, Config, SpendAction}

validator seal_draw(config: Config) {
  mint(action: Action, p: PolicyId, tx: Transaction) {
    draw.mint_handler(config, action, p, tx)
  }

  spend(_d: Option<Data>, action: SpendAction, r: OutputReference, tx: Transaction) {
    draw.spend_handler(action, r, tx)
  }

  else(_) {
    fail
  }
}
