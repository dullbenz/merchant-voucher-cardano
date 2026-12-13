// Steel Draw pilot factory, TEST-ADA, Preprod only (lib/steel_draw/factory.ak,
// spec/steel-draw-pilot.md). Applied with the bootstrap out-ref only.
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction, find_input}
use steel_draw/factory

validator steel_draw_factory(boot: OutputReference) {
  mint(_redeemer: Data, f: PolicyId, tx: Transaction) {
    factory.bootstrap(boot, f, tx)
  }

  spend(_d: Option<Data>, _redeemer: Data, r: OutputReference, tx: Transaction) {
    expect Some(input) = find_input(tx.inputs, r)
    expect Script(f) = input.output.address.payment_credential
    factory.admit(input.output, f, tx)
  }

  else(_) {
    fail
  }
}
