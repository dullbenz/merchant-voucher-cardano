use cardano/address.{Credential}
// SealDraw V3 verifier (lib/seal_draw/verifier.ak, spec/sealdraw-v3.md).
// No parameters. Run as a zero-ADA withdrawal in every verification step; its
// credential is registered once and can never be deregistered, so steps stay
// possible for every draw.
use cardano/certificate.{Certificate, RegisterCredential}
use cardano/transaction.{Transaction}
use seal_draw/verifier

validator seal_draw_verifier {
  withdraw(_redeemer: Data, _account: Credential, tx: Transaction) {
    verifier.check(tx)
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    when certificate is {
      RegisterCredential { .. } -> True
      _ -> False
    }
  }

  else(_) {
    fail
  }
}
