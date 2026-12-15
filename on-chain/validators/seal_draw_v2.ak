// SealDraw V2 draw validator, TEST-ADA, Preprod only (lib/seal_draw/v2.ak,
// spec/seal-draw-v2.md). Applied with the V2 factory hash, the V2 Settings
// NFT and network magic. Same datum and redeemer ABI as the pilot.
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use seal_draw/draw.{Action, Config, SpendAction}
use seal_draw/v2

validator seal_draw_v2(config: Config) {
  mint(action: Action, p: PolicyId, tx: Transaction) {
    v2.mint_handler(config, action, p, tx)
  }

  spend(_d: Option<Data>, action: SpendAction, r: OutputReference, tx: Transaction) {
    draw.spend_handler(action, r, tx)
  }

  else(_) {
    fail
  }
}
