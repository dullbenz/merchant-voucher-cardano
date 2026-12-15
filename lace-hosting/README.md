# SealDraw hosting

How the SealDraw V3 app reaches its chain service:

```
browser ──same origin──▶ Vercel (app + relay.mjs) ──signed route──▶ Caddy (sealdraw.caddy)
                                                                  ──▶ host/service.mjs  127.0.0.1:18793
                                                                      host/worker-service.mjs (no port)
```

- **The app and relay** are a static Vite build plus one serverless function,
  [`relay.mjs`](relay.mjs), packaged by [`package.mjs`](package.mjs). The
  relay forwards only the routes in [`routes.mjs`](routes.mjs) and signs each
  request with a dedicated route secret.
- **The participant service**,
  [`off-chain/src/seal-draw/host/service.mjs`](../off-chain/src/seal-draw/host/service.mjs),
  serves the [v1 API](../spec/seal-draw-api-v1.md) for one pinned release on
  one network. It builds unsigned transactions and submits the ones the wallet
  owner has signed. It holds no wallet key.
- **The operator worker**,
  [`off-chain/src/seal-draw/host/worker-service.mjs`](../off-chain/src/seal-draw/host/worker-service.mjs),
  fills orders, contributes to the seal, proves (chiavdf) and settles. It
  has its own key and no port, and cannot be reached through the relay.

The VPS units, their deployment and the owner's cutover steps are in
[deploy/README.md](deploy/README.md).

## One network, one origin, one pin

Every surface must agree on three values. Anything else is refused.

| Value | Where it is set | Checked by |
| --- | --- | --- |
| Network: `preprod` (staging) or `mainnet` | Repository variable `SEALDRAW_NETWORK` (default `preprod`), which becomes the app's `VITE_SEALDRAW_NETWORK`; on the VPS, the network named in the deployment record | The app signs nothing unless `/context` reports its network. `smoke.mjs` and `verify-release.mjs` check the pinned identity (magic, system start, pinned block) of `SEALDRAW_NETWORK`. |
| Origin (default `https://sealdraw.vercel.app`) | `SEALDRAW_ORIGIN`: as a repository variable, on Vercel (production env), and in `/etc/sealdraw/service.env` | [`routes.mjs`](routes.mjs) `originOf`. Both the relay and the service refuse requests from any other origin. `check-target.mjs` requires the Vercel domain to be this origin's host. |
| Release pin: the V3 manifest digest | `SEALDRAW_PUBLIC_PIN` in the `sealdraw-deploy-plan` and `sealdraw-app` environments, `SD_PIN` on the VPS, and `pins.current` in `deploy.json` | The service, the deployer's health check, the app build and the smoke check all recompute it from the served deployment. |

V3 is the only release, so `SEALDRAW_PUBLIC_LEGACY_PINS` is empty. The legacy
mechanism stays in place for a later upgrade.

The frozen hackathon reviewer site (`seal-draw-preprod-review.vercel.app`)
is a separate, frozen deployment. Nothing here builds or changes it, and the
API refuses its origin.

## Relay settings (Vercel production environment)

| Variable | Meaning |
| --- | --- |
| `SEALDRAW_ROUTE_SECRET` | 32 random bytes in lowercase hex, used only for the relay. The VPS holds the same value as the `route` credential. Install it through private stdin, never as a command argument, and never in Git or an artifact. |
| `SEALDRAW_RELAY_HOST` | The VPS's verified, SealDraw-branded DNS name: hostname only, with no scheme, path or port. The same name goes in the [Caddy site](sealdraw.caddy). |
| `SEALDRAW_ORIGIN` | Only when the origin is not the default. |

Each relay request binds the method, path, filters, body, origin, cookie,
CSRF field and any intent idempotency key to an HMAC with a single-use nonce
and a 30-second clock tolerance. On the VPS, an unauthenticated request to
the context endpoint must return 401.

## GitHub Actions

- **Push to `main`.** [`seal-preview.yml`](../.github/workflows/seal-preview.yml)
  builds and tests the app package with no pin; a build with no pin cannot
  offer signing.
- **Automatic deploy.**
  [`sealdraw-deploy.yml`](../.github/workflows/sealdraw-deploy.yml) validates
  `main`, ships the VPS release and publishes the app (see
  [deploy/README.md](deploy/README.md)).
- **Manual release.** A `workflow_dispatch` of `SealDraw public sites` with
  `site: app`, `release_sha` (the reviewed tip of `main`) and
  `manifest_sha256` (the pin) publishes only the app.

The default smoke check requires disabled writes and zero advertised actions.
With `SEALDRAW_SMOKE_MODE=open` it requires every participant action and an
online worker.

## Local package check

Use Node 22.17 or a later Node 22 release with the locked dependencies. From
the repository root:

```sh
npm ci --prefix off-chain
npm ci --prefix seal-draw-web
node --test lace-hosting/routes.test.mjs
VITE_SEALDRAW_NETWORK=preprod VITE_SEALDRAW_MANIFEST_SHA256="$PIN" npm --prefix seal-draw-web run build
stage=$(mktemp -d)
node lace-hosting/package.mjs "$stage/sealdraw"
```

Only that directory belongs in the `sealdraw` Vercel project. Never upload a
checkout, credential file, ledger or wallet.

## Verify before and after a release

```sh
# The packaged relay against the VPS (route secret from a private file):
SEALDRAW_NETWORK=preprod SEALDRAW_EXPECT_PIN="$PIN" SEALDRAW_ROUTE_FILE="$route_file" \
  SEALDRAW_RELAY_HOST="$relay_host" node lace-hosting/smoke.mjs "$stage/sealdraw"
# The published site:
SEALDRAW_NETWORK=preprod SEALDRAW_EXPECT_PIN="$PIN" node lace-hosting/smoke.mjs https://sealdraw.vercel.app
# The published site in ephemeral Chromium with a synthetic Lace connector:
SEALDRAW_NETWORK=preprod SEALDRAW_EXPECT_PIN="$PIN" node lace-hosting/verify-origins.mjs
```

Add `--open` once writes are open. These checks never sign or create an
intent. `verify-origins.mjs` uses the web package's Playwright Chromium in a
fresh profile, so real extension consent remains a separate manual check.
