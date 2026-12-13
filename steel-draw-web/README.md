# SealDraw web

[Open SealDraw](https://sealdraw.vercel.app/) or [check your Lace setup](https://sealdraw.vercel.app/#/wallet). The hosted build is read-only and cannot request transaction signatures or submit transactions.

This is the Preprod-only browser client. It uses the user's Lace extension and the [same-origin v1 service](../spec/steel-draw-api-v1.md). The [historical reviewer](https://seal-draw-preprod-review.vercel.app/) remains separate.

## Local checks

Use Node 22.17 or later. From the repository root run `just -f steel-draw-web/Justfile test`, then `just -f steel-draw-web/Justfile browser-test`. The second command includes the strict TypeScript and production build. It needs an installed Playwright Chromium browser. Use `STEEL_DRAW_SCREENSHOTS` to name an existing local directory for screenshots.

The browser checks use intercepted responses at a reserved invalid origin and a wallet shim. The fixture manifest is injected into a separate in-memory bundle. The suite checks the normal release bundle for test data. These checks provide no evidence of extension compatibility, script evaluation or live settlement.

`just -f steel-draw-web/Justfile dev` serves the app on loopback port 5197. Without the HTTP service it displays the unavailable state. No devnet or wallet emulator starts.

## Two local integration checks

After `just build`, run `just -f steel-draw-web/Justfile test-integration`. This requires Node 22.17+, Playwright Chromium, OpenSSL with `-addext`, Aiken on PATH and Python 3. The browser builds into a temporary directory and connects to a random loopback HTTPS port. The service, outbox logic, transaction builder and verifier worker are real. Two in-memory Ed25519 accounts supply a test CIP-30 interface, and Scalus evaluates and applies the compiled scripts. Settings, the factory, reference carrier and balances are seeded. Only the test process controls time. No wallet code enters the release bundle. Screenshots from this test show test data.

The run exercises all ten user actions over two draws. It checks auto-fill and manual fill, a lost response after delivery, proof restart, claim, refund, creator recovery and cancellation even after reclamation. It also checks that the ledger rejects an unsigned transaction and spent inputs. A proof can use a different number of checkpoints on each run.

The separate `just -f devnet/Justfile steel-draw-replay` starts a dedicated local Yaci node with test magic 42. Use an exclusive devnet environment. This path runs the pilot validator family, independent Settings, factory, carrier, four disposable local roles, signed script transactions and Ogmios evaluation. It waits for real sale and seal boundaries, then checks settlement, sweep, claim and recovery. Allow at least 20 minutes. The script uses the pilot's transcript domain 1 and translates validity intervals into the local genesis slots. It never presents the local chain as Preprod or calls the Preprod HTTP identity gate. Evidence is written to `off-chain/build/steel-draw-node-*.json`. Keep devnet logs private. The separate [Preprod checklist](../docs/steel-draw-preprod-gate.md) covers genuine Lace and live-chain acceptance.

## Integration gates

- Serve the client over HTTPS with the service at `/api/v1` under the same origin. Keep credentials and all operational keys outside this component.
- Compute the deployment's SHA-256 independently from the canonical Manifest in the spec. Supply only its lowercase digest in `VITE_STEEL_DRAW_MANIFEST_SHA256` at build time. A missing or mismatched pin disables signing. The reference script carrier is pinned. The current Settings and factory references come from the live service for Create.
- Check the full response contract including exact HTTP statuses, wallet binding continuity, account changes, fresh Preprod outrefs, expiry, effects, reconciliation and rollback. Browser storage is scoped by a hash of the connected account and the deployment ID. It holds transaction tracking records, never signing keys or witnesses.
- Before opening any action, separately validate its exact evaluated transaction, real Lace review and network selection, submission and confirmed effects on the approved test deployment. Never advertise a capability before that gate passes. The backend owns auto-fill, proof checkpoints and settlement. The browser reports observed progress and offers permitted wallet actions.
