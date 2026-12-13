# Steel Draw interactive lab

This is **a separate Vercel site** from the [public Preprod reviewer](https://lotbill-preprod-review.vercel.app/). It runs the real create, order, fill and refund operations on a private Cardano devnet using faucet test ADA. This reuses the **refund-only** escrow deployment; there is no winner or v4 contribution action in this interface. No browser wallet or recovery phrase is needed. The reviewer remains the evidence for the separately executed public Preprod payout demo.

## Open the lab

Enter the demo access code privately provided by the operator. Create a devnet wallet called Creator. Set a five-minute (300-second) sale and create a draw. Create a second devnet wallet called Buyer, place a test ticket order, then fill that order on an available shard before the sale closes. The ticket is shown in the buyer's receipts after confirmation. The test refund opens two minutes after close.

This is a shared, temporary test lab for the people given its code. Do not put personal information in wallet names; they are visible to everyone with lab access. Wallets disappear when the local app restarts. Use different wallet labels when testing concurrently. Refresh after each confirmation; when an action times out, check the displayed state before retrying. The access code is not a wallet key.

## VPS leg (operator)

1. Build the original off-chain devnet app with the checked on-chain blueprint and dependencies. From the repository root, run `just build` (or compile `off-chain/dist` after placing the checked `blueprint/plutus.json` at the normal location). Do not include `.env.local` or any signing keys in the release artifact.
2. Run `node hosted-lab/start-devnet-ui.mjs` in the **same private network namespace** as Yaci and Ogmios. The launcher checks testnet magic 42, one-second slots, fresh tip, and matching genesis before starting the app. Existing app port 8787 must remain **loopback-only** inside that namespace. Never publish ports 8787, 8080, 10000, 1337, or Yaci's node ports.
3. Run `node --env-file=/run/secrets/steel-draw-gateway.env hosted-lab/gateway.mjs` in the same namespace. Use a read-only mounted file readable only by the gateway user. It contains **only** `STEEL_DRAW_GATEWAY_TOKEN` and optionally `STEEL_DRAW_GATEWAY_BIND` (default `127.0.0.1`) or `STEEL_DRAW_GATEWAY_PORT` (default `18787`). Generate the token locally with a cryptographically secure generator; keep it out of shell history, argv, logs, GitHub, and user-facing bundles. The gateway accepts the token as a Bearer credential over TLS. No chain signing credential goes in either environment.
4. Refer Caddy's dedicated HTTPS vhost to port 18787 with no public plain HTTP proxy. If the gateway is in a container namespace and Caddy runs on the host, publish **only** gateway port 18787 on host loopback (e.g. Docker `-p 127.0.0.1:18787:18787` on the namespace-owning container and `STEEL_DRAW_GATEWAY_BIND=0.0.0.0` in the gateway), or use a private network hop. Do not expose the gateway port directly outside the VPS.
5. Confirm unauthenticated GET to `/api/info` returns 401. An authorized request must show `magic: 42`, `heldWallets: true`, and only the short test instance. The gateway never forwards `/api/submit`, arbitrary wallet addresses, arbitrary signatures, unknown methods, or arbitrary fields; it serializes writes and bounds wallets, amounts, request size and operation rates. The fixed per-process test budget allows eight wallet attempts and 160 mutation attempts, plus minute-based request caps. If exhausted, review operator logs and restart the gateway only when appropriate; no per-user account or public faucet is intended.

## Vercel leg (operator)

Run these from the repository root to make a standalone artifact, without linking the Preprod reviewer project:

```sh
node hosted-lab/package-assets.mjs
node hosted-lab/verify-assets.mjs
npm --prefix hosted-lab test
artifact="$(mktemp -d)"
cp -R hosted-lab/public hosted-lab/api hosted-lab/package.json hosted-lab/protocol.mjs \
  hosted-lab/verify-assets.mjs hosted-lab/vercel.json "$artifact/"
# Link and deploy $artifact as a NEW Vercel project using the CLI.
```

Configure these **server-side** variables in the new Vercel project:

| Variable | Meaning |
| --- | --- |
| `STEEL_DRAW_PUBLIC_ORIGIN` | Exact HTTPS alias testers will open, e.g. `https://steel-draw-lab.vercel.app`. Do not use the internal build URL; POST origin validation is exact. |
| `STEEL_DRAW_GATEWAY_ORIGIN` | Exact HTTPS origin of the dedicated Caddy vhost, with no path. |
| `STEEL_DRAW_DEMO_CODE` | A random URL-safe access code (24–128 characters), shared only with designated test users. |
| `STEEL_DRAW_COOKIE_KEY` | A separate random URL-safe session signing key (24–128 characters), never shared with users or the VPS. |
| `STEEL_DRAW_GATEWAY_TOKEN` | The exact same random URL-safe token (24–128 characters) securely installed in the VPS gateway. |

All three secrets must be different. Set them as sensitive values; if using the CLI, pass stdin from a private file rather than supplying a secret as a command-line value. The frontend accepts the demo code only at its same-origin JSON login endpoint and creates a two-hour HttpOnly, Secure, SameSite=Strict session. A tester's browser never receives the Vercel session-signing key or the VPS bearer token. Revoke lab access by changing the code **and** cookie signing key, and redeploy the lab.

Production smoke test (on the stable lab alias): confirm viewing the HTML does not grant API access; verify login; wait for the test-only network badge; then create a wallet and a draw, place and fill one order, and verify the actual chain confirmations. Only announce working interactive hosting after that succeeds. The focused tests use loopback and controlled fixtures; they don't claim a Vercel deployment or live purchase.
