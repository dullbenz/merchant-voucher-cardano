# SealDraw · Lace setup host

[Open wallet setup](https://sealdraw.vercel.app/#/wallet) in a Chrome
profile with Lace. Select Preprod in Lace and choose **Connect Lace** to
check public test outputs and collateral. Only approve the wallet connection.
This release cannot create a draw, request a transaction signature or submit
a payment. Use a disposable wallet and test ADA only. Keep the
[historical reviewer](https://seal-draw-preprod-review.vercel.app) separate.

The [original address](https://steel-draw-lace.vercel.app/#/wallet) remains a fallback. Each site has a separate
host-only session and Lace permission. Reconnect on the selected site. Neither
site transfers wallet consent or session data to the other.

## Read-only pilot deployment

The browser uses the same-origin [v1 API](../spec/steel-draw-api-v1.md).
Vercel relays context, draw list and detail, wallet check and wallet positions.
Both the relay and private service enforce that list. The service verifies the
release pin and reads public data from Preprod Koios, including script,
address and output queries. The API checks network identity, the historical
block, protocol parameters, tip, live carrier, factory and Settings. An output
match confirms chain data. It does not prove control of a wallet.

The private VPS service uses the project’s chain reader and session handler.
It has no signing key, provider key, transaction builder or submitter. Its
write mode is fixed to disabled. Sessions and request replay tracking are in
memory. Keep a single instance and reconnect after a restart. The pilot’s
per-IP read quota is shared by users of each origin.

### Manual packaging

Use Node 22.17 or a compatible Node 22 release with the locked dependencies.
Use the independently verified API v1 digest of the confirmed pilot. From the
repository root, with `STEEL_PUBLIC_PIN` set to that digest, run

```sh
npm ci --prefix off-chain
npm ci --prefix steel-draw-web
node --test lace-hosting/routes.test.mjs
VITE_STEEL_DRAW_ONBOARDING_ONLY=1 VITE_STEEL_DRAW_MANIFEST_SHA256="$STEEL_PUBLIC_PIN" \
  npm --prefix steel-draw-web run build
stage=$(mktemp -d)
node lace-hosting/package.mjs "$stage/steel-draw-lace" --routed "$stage/private-api"
```

Only the first directory belongs in the separate `steel-draw-lace` Vercel
project. Never upload a checkout, credential file, ledger or wallet. The
second directory contains the bundled VPS service. Mount the locked
off-chain dependencies at its `node_modules` path. Run `node private.mjs` as
a non-root user. Set the following on the VPS.

| Variable | Meaning |
| --- | --- |
| `STEEL_PUBLIC_MANIFEST` | Path to the reviewed deployed manifest with public fields only |
| `STEEL_PUBLIC_PIN` | Independent v1 digest matching the browser build |
| `STEEL_ROUTE_FILE` | Absolute path to a private file holding 32 random bytes in lowercase hexadecimal |
| `STEEL_CONTAINER` | Set to `1` only inside a container with host binding `127.0.0.1:18789:18789`. Otherwise the server listens on loopback. |

Use a dedicated relay credential, independent of every wallet and provider.
Install it as the sensitive server-side production variable
`STEEL_ROUTE_SECRET` in Vercel using private stdin. It must stay outside
release artifacts, command arguments and Git. Each relay request binds the
method, path, filters, body, origin, cookie and CSRF field to an HMAC with a
single-use nonce and 30-second clock tolerance.

The [Caddy site](pilot.caddy) matches the HTTPS origin in [routes.mjs](routes.mjs).
Install it as a separate site and validate Caddy before reloading. An
unauthenticated request to its context endpoint must return 401. Private
logs should contain only the request ID, route template and status.

### Verify before and after deployment

The first check exercises the packaged relay against the VPS. The second
checks the stable Vercel alias after a manual production deployment.

```sh
STEEL_EXPECT_PIN="$STEEL_PUBLIC_PIN" STEEL_ROUTE_FILE="$private_route_file" \
  node lace-hosting/smoke.mjs "$stage/steel-draw-lace"
STEEL_EXPECT_PIN="$STEEL_PUBLIC_PIN" \
  node lace-hosting/smoke.mjs https://sealdraw.vercel.app --historical-outputs
STEEL_EXPECT_PIN="$STEEL_PUBLIC_PIN" node lace-hosting/verify-origins.mjs
```

Run the last command only after verifying both production domains belong
to the same interactive project. It checks both public sites, including CSP,
cross-origin rejection and the wallet setup page. It uses the web package's
Playwright Chromium and a synthetic Lace connector in a fresh profile. Actual
extension consent remains a separate manual check. An alias attached to a
single protected preview may require Vercel sign-in. Keep preview protection
in place and attach the public names to the production project.

Match the printed context request ID to the private service log. The optional
historical check requires the published test refund to remain unspent and
the claim to remain spent. It also exercises the wallet positions route.
To restore the original setup-only package, build with the browser pin unset,
omit `--routed` and the second directory, and smoke-test with
`STEEL_EXPECT_PIN` unset. It serves only context and wallet checking.

## Transaction release

The [worker](../off-chain/src/steel-draw/worker/worker.mjs) and
[optional contributor](../off-chain/src/steel-draw/worker/SEAL-POLLER.md)
are separate processes. Never share the worker’s reserved collateral,
signer or pending transactions between them. The monitoring deployment
uses `--observe --watch`, which cannot submit. A contribution is optional.

Opening wallet actions needs the separate [browser integration gates](../steel-draw-web/README.md),
a durable outbox and reconciliation after lost replies or restarts. Do not
forward worker commands or a server-wallet signing API through this relay.
