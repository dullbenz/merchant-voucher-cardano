# SealDraw · Preprod participant host

[Open wallet setup](https://sealdraw.vercel.app/#/wallet) in a Chrome
profile with Lace. Select **Network → Testnet → Preprod** in Lace and choose **Connect Lace** to
check your Preprod test ADA balance. Connecting does not request a signature.
When the pilot is open, review each draw or order and sign in Lace. Use a disposable wallet and test ADA only. Keep the
[historical reviewer](https://seal-draw-preprod-review.vercel.app) separate.

Only the canonical interactive origin receives a host-only session. All other hosts and foreign origins are rejected. The historical reviewer cannot use the wallet API.
Use the same independently verified deployment digest on the server and in the app build.

## Participant routes and read-only fallback

The browser uses the same-origin [v1 API](../spec/seal-draw-api-v1.md).
Vercel relays context, draw list and detail, wallet check and wallet positions.
The participant service also accepts transaction status, intent and witness
requests. Every participant transaction requires the wallet owner’s signature.
The worker runs separately and cannot be invoked through the relay. The service verifies the
release pin and reads public data from Preprod Koios, including script,
address and output queries. The API checks network identity, the historical
block, protocol parameters, tip, live carrier, factory and Settings. An output
match confirms chain data. It does not prove control of a wallet.

The read-only fallback in `private.mjs` uses the project’s chain reader and session handler.
It has no signing key, provider key, transaction builder or submitter. Its
write mode is fixed to disabled. Sessions and request replay tracking are in
memory. Keep a single instance and reconnect after a restart. The pilot’s
per-IP read quota is shared by users of each origin.

### GitHub Actions releases

Pushes to `main` test the historical reviewer and the participant app package.
Keep the optional preview flag unset. After both jobs pass, use the
[SealDraw public sites workflow](../.github/workflows/seal-preview.yml) on
`main` for one site at a time. Set `release_sha` to the full reviewed commit
at the tip of `main`. The workflow checks that tip again before publishing.

| Site | GitHub environment | Existing production domain | Additional checks |
| --- | --- | --- | --- |
| `reviewer` | `sealdraw-reviewer` | `seal-draw-preprod-review.vercel.app` | Keep `DEMETER_API_KEY` on Vercel. Leave the workflow manifest input empty. |
| `app` | `sealdraw-app` | `sealdraw.vercel.app` | Smoke-test the routed package first. Set the environment variable `SEALDRAW_PUBLIC_PIN` and the workflow input `manifest_sha256` to the same independently verified v1 digest. For older releases still served, set `SEALDRAW_PUBLIC_LEGACY_PINS` and the input `legacy_manifest_sha256s` to the same comma list. A build whose current pin is not the pilot's must list the pilot's pin; see [the V2 upgrade](../spec/seal-draw-v2.md#same-url-production-upgrade-two-pinned-manifests). |

Each GitHub environment needs its own `VERCEL_TOKEN` secret and the
`VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` variables for the existing project.
Restrict production dispatches to reviewed `main` releases. Keep the two
relay settings on Vercel. Never supply the previous pilot digest to a new
deployment. A successful reviewer release is independent of the app gate.
Keep the service disabled throughout deployment. The default smoke check
requires disabled writes, zero advertised actions, a fresh tip and the
independently verified pin. A build with no pin cannot offer signing.

An opt-in automatic path deploys the VPS, reviewer and app after validated
pushes to `main`; it is off unless `SEALDRAW_DEPLOY=enabled`. See
[deploy/README.md](deploy/README.md).

Record the previous deployment ID from the workflow log. If verification
fails, stop further releases and restore the last verified version through
the release process, keeping the app, relay and service pin together.

### Local package check

Use Node 22.17 or a compatible Node 22 release with the locked dependencies.
Use the independently verified API v1 digest of the confirmed pilot. From the
repository root, with `SEALDRAW_PUBLIC_PIN` set to that digest, run

```sh
npm ci --prefix off-chain
npm ci --prefix seal-draw-web
node --test lace-hosting/routes.test.mjs
VITE_SEALDRAW_MANIFEST_SHA256="$SEALDRAW_PUBLIC_PIN" \
  npm --prefix seal-draw-web run build
stage=$(mktemp -d)
node lace-hosting/package.mjs "$stage/sealdraw" --routed "$stage/private-api"
```

Only the first directory belongs in the separate `sealdraw` Vercel
project. Never upload a checkout, credential file, ledger or wallet. The
second directory contains only the bundled read-only VPS fallback. Mount the locked
off-chain dependencies at its `node_modules` path. Run `node private.mjs` as
a non-root user. Set the following on the VPS.

| Variable | Meaning |
| --- | --- |
| `SEALDRAW_PUBLIC_MANIFEST` | Path to the reviewed deployed manifest with public fields only |
| `SEALDRAW_PUBLIC_PIN` | Independent v1 digest matching the browser build |
| `SEALDRAW_ROUTE_FILE` | Absolute path to a private file holding 32 random bytes in lowercase hexadecimal |
| `SEALDRAW_CONTAINER` | Set to `1` only inside a container with host binding `127.0.0.1:18789:18789`. Otherwise the server listens on loopback. |

Use a dedicated relay credential, independent of every wallet and provider.
Install it as the sensitive server-side production variable
`SEALDRAW_ROUTE_SECRET` in Vercel using private stdin. It must stay outside
release artifacts, command arguments and Git. Each relay request binds the
method, path, filters, body, origin, cookie, CSRF field and any intent idempotency key to an HMAC with a
single-use nonce and 30-second clock tolerance.

Set `SEALDRAW_RELAY_HOST` to the same independently verified, SealDraw-branded DNS name in the Vercel server environment, local routed smoke check and [Caddy site](pilot.caddy). Use only the hostname without a scheme, path, credentials or port. Verify its DNS ownership and TLS certificate before passing any requests. A missing host disables relaying.
Install it as a separate site and validate Caddy before reloading. An
unauthenticated request to its context endpoint must return 401. Private
logs should contain only the request ID, route template and status.

### Verify before and after deployment

The first check exercises the packaged relay against the VPS. The second
checks the stable Vercel alias after the GitHub Actions release.

```sh
SEALDRAW_EXPECT_PIN="$SEALDRAW_PUBLIC_PIN" SEALDRAW_ROUTE_FILE="$private_route_file" \
  node lace-hosting/smoke.mjs "$stage/sealdraw"
SEALDRAW_EXPECT_PIN="$SEALDRAW_PUBLIC_PIN" \
  node lace-hosting/smoke.mjs https://sealdraw.vercel.app --historical-outputs
SEALDRAW_EXPECT_PIN="$SEALDRAW_PUBLIC_PIN" node lace-hosting/verify-origins.mjs
```

For a separately approved opening, start the restricted worker and confirm
its heartbeat. Enable the pinned participant service, then repeat the two
public checks with `--open` to verify the action list, Create screen, active
admissions and worker status. These checks never sign or create an intent.
If automatic fills stop, the participant gateway keeps the selected mode.
Buyers can still fill valid orders with Lace or cancel. For a full stop
disable writes, retain the durable journal and reconcile pending hashes
before switching services. Never resubmit a transaction on restart.

Run the last command only after verifying the canonical domain belongs
to the interactive project. It checks this site, including CSP,
cross-origin rejection and the wallet setup page. It uses the web package's
Playwright Chromium and a synthetic Lace connector in a fresh profile. Actual
extension consent remains a separate manual check. An alias attached to a
single protected preview may require Vercel sign-in. Keep preview protection
in place and attach only the canonical name to the production project.

Match the printed context request ID to the private service log. The optional
historical check requires the published test refund to remain unspent and
the claim to remain spent. It also exercises the wallet positions route.
To restore the original setup-only package, build with the browser pin unset,
omit `--routed` and the second directory, and smoke-test with
`SEALDRAW_EXPECT_PIN` unset. It serves only context and wallet checking.

## Transaction release

The [worker](../off-chain/src/seal-draw/worker/worker.mjs) and
[optional contributor](../off-chain/src/seal-draw/worker/SEAL-POLLER.md)
are separate processes. Never share the worker’s reserved collateral,
signer or pending transactions between them. The monitoring deployment
uses `--observe --watch`, which cannot submit. A contribution is optional.

Opening wallet actions needs the separate [browser integration gates](../seal-draw-web/README.md),
a durable outbox and reconciliation after lost replies or restarts. Do not
forward worker commands or a server-wallet signing API through this relay.
