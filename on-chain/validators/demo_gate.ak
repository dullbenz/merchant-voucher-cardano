// LotBill closed demo, TEST-ADA ONLY: one-shot creation gate (lib/lotbill3/gate.ak).
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use lotbill3/gate.{Fixture}

validator demo_gate(
  fixtures: List<Fixture>,
  creator: ByteArray,
  buyers: List<ByteArray>,
  settings_policy: PolicyId,
  settings_name: ByteArray,
) {
  mint(seed: OutputReference, g: PolicyId, tx: Transaction) {
    gate.check(fixtures, creator, buyers, settings_policy, settings_name, seed, g, tx)
  }

  else(_) {
    fail
  }
}
