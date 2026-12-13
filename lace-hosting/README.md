# Steel Draw · Lace setup host

[Open the setup site](https://steel-draw-lace.vercel.app) in a Chrome profile
with Lace on Cardano Preprod. Use a disposable wallet and test ADA only.
Connect Lace to compare the wallet's public outputs with Preprod and see
whether collateral is available. No seed words, payment keys, password,
signature or deposit are needed. This host does not run a draw.

The setup release serves the production UI and only the context and wallet
check routes of the same-origin v1 service. It sends output references to
public Preprod Koios after checking the network identity, historical block,
protocol parameters and tip. An output match verifies chain data. Only an
actual signature would prove control. A cold start can invalidate a session.
Reload and reconnect if a check expires. No transaction state is stored.

## Package and verify

Use pinned Node 22.17 with the locked dependencies for both packages.
From the repository root, in a clean shell, run

```sh
npm ci --prefix off-chain
npm ci --prefix steel-draw-web
unset VITE_STEEL_DRAW_MANIFEST_SHA256
VITE_STEEL_DRAW_ONBOARDING_ONLY=1 npm --prefix steel-draw-web run build
stage=$(mktemp -d)
node lace-hosting/package.mjs "$stage/steel-draw-lace"
node lace-hosting/smoke.mjs "$stage/steel-draw-lace"
```

Only the newly packaged directory belongs in the separate Vercel project
`steel-draw-lace`. Never upload a checkout, a credential file, a ledger,
or a wallet. Keep the historical reviewer project separate.

The smoke check queries Preprod. It checks the pinned block and tip, an
empty synthetic account, origin and CSRF handling, and closed write routes.
To check a published unspent refund and a spent winning claim as well, run

```sh
node lace-hosting/smoke.mjs https://steel-draw-lace.vercel.app --historical-outputs
```

The optional check relies on the old refund output still being unspent.
It cannot attest to the extension or to any new draw.

## Transaction release

Keep the setup-only package out of a signing release. The latter needs a
confirmed new manifest, an independent browser pin, the persistent API
routed under the same origin, and reliable observation of original hashes
after timeouts and restarts. Follow the [browser integration gates](../steel-draw-web/README.md)
and [optional contributor instructions](../off-chain/src/steel-draw/worker/SEAL-POLLER.md).
Keep worker keys and provider credentials outside the browser project.
The optional contributor is independent of the winner and refund paths.
