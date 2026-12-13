# SealDraw web

[Open SealDraw](https://sealdraw.vercel.app/) or [check your Lace setup](https://sealdraw.vercel.app/#/wallet). Connecting checks your Preprod account without requesting a signature. Transaction controls depend on the live deployment, available actions and pilot limits. You review and approve each transaction in Lace.

This is the Preprod-only browser client. It uses the user's Lace extension and the [same-origin v1 service](../spec/seal-draw-api-v1.md). The [historical reviewer](https://seal-draw-preprod-review.vercel.app/) remains separate.

## Reloading a connected tab

After you connect, reloading that tab makes one connection request to Lace.
[Lace can reset its page-level flag on reload](https://github.com/input-output-hk/lace/blob/6d7ee91/packages/module/dapp-connector-cardano/src/browser/cardano-wallet-api.ts#L230-L284).
The extension checks permissions again and can ask for approval if needed.
A refusal, account change or network mismatch clears the reconnect preference
before any wallet check reaches the service. Disconnect also clears it.
A fresh tab or unavailable storage requires a manual connection.

Only a fingerprint is saved for reconnection in session storage. No address,
balance, signing material, transaction approval or API binding is restored
from it. In-progress transaction hashes are reconciled separately. The
browser never signs on reload. If Lace reports no unused addresses, the
wallet's own change address can receive test funds according to
[CIP-30](https://cips.cardano.org/cip/CIP-0030). With no payment address,
open Receive in Lace after selecting Network → Testnet → Preprod.

## When Lace is asked for collateral

Connection, reload, background updates and ordinary orders use spendable outputs only.
When the user selects a script action, SealDraw requests the separate reserve, verifies the combined set on Preprod and checks it again before and after signing. Only that review shows the amount at risk.

## Local checks

Use Node 22.17 or later. From the repository root run `just -f seal-draw-web/Justfile test`, then `just -f seal-draw-web/Justfile browser-test`. The second command includes the strict TypeScript and production build. It needs an installed Playwright Chromium browser. Use `SEALDRAW_SCREENSHOTS` to name an existing local directory for screenshots.

The browser checks use intercepted responses at a reserved invalid origin and a wallet shim. The fixture manifest is injected into a separate in-memory bundle. The suite checks the normal release bundle for test data. These checks provide no evidence of extension compatibility, script evaluation or live settlement.

`just -f seal-draw-web/Justfile dev` serves the app on loopback port 5197. Without the HTTP service it displays the unavailable state. No devnet or wallet emulator starts.

## Two local integration checks

After `just build`, run `just -f seal-draw-web/Justfile test-integration`. This requires Node 22.17+, Playwright Chromium, OpenSSL with `-addext`, Aiken on PATH and Python 3. The browser builds into a temporary directory and connects to a random loopback HTTPS port. The service, outbox logic, transaction builder and verifier worker are real. Two in-memory Ed25519 accounts supply a test CIP-30 interface, and Scalus evaluates and applies the compiled scripts. Settings, the factory, reference carrier and balances are seeded. Only the test process controls time. No wallet code enters the release bundle. Screenshots from this test show test data.

The run exercises all ten user actions over two draws. It checks auto-fill and manual fill, a lost response after delivery, proof restart, claim, refund, creator recovery and cancellation even after reclamation. It also checks that the ledger rejects an unsigned transaction and spent inputs. A proof can use a different number of checkpoints on each run.

For an additional transport check, run `SEALDRAW_TEST_MTLS=1 just -f seal-draw-web/Justfile test-integration`. The local test adds a second loopback endpoint and ephemeral, mutually authenticated TLS peers between the browser helper and the test API. The helper forwards only same-origin participant requests. The test refuses unknown peers and excludes worker jobs, signing and arbitrary submission routes. This runs entirely on one computer with test certificates, test keys and a simulated ledger. It does not change the public relay, authorize a remote connection or verify browser certificate trust for a real wallet.

The separate `just -f devnet/Justfile seal-draw-replay` starts a dedicated local Yaci node with test magic 42. Use an exclusive devnet environment. This path runs the pilot validator family, independent Settings, factory, carrier, four disposable local roles, signed script transactions and Ogmios evaluation. It waits for real sale and seal boundaries, then checks settlement, sweep, claim and recovery. Allow at least 20 minutes. The script uses the pilot's transcript domain 1 and translates validity intervals into the local genesis slots. It never presents the local chain as Preprod or calls the Preprod HTTP identity gate. Evidence is written to `off-chain/build/seal-draw-node-*.json`. Keep devnet logs private. The separate [Preprod checklist](../docs/seal-draw-preprod-gate.md) covers genuine Lace and live-chain acceptance.

## Integration gates

- Serve the client over HTTPS with the service at `/api/v1` under the same origin. Keep credentials and all operational keys outside this component.
- Compute the deployment's SHA-256 independently from the canonical Manifest in the spec. Supply only its lowercase digest in `VITE_SEALDRAW_MANIFEST_SHA256` at build time. A missing or mismatched pin disables signing. The reference script carrier is pinned. The current Settings and factory references come from the live service for Create.
- Check the full response contract including exact HTTP statuses, wallet binding continuity, account changes, fresh Preprod outrefs, expiry, effects, reconciliation and rollback. Browser storage is scoped by a hash of the connected account and the deployment ID. It holds transaction tracking records, never signing keys or witnesses.
- Before opening the test pilot, check the paused service, independent pin, session, worker readiness and evaluated transaction flow. Verify actual Lace approval, submission and confirmed effects on the approved Preprod deployment before reporting a live purchase or payout. The backend owns auto-fill, proof checkpoints and settlement. The browser reports observed progress and offers permitted wallet actions.
