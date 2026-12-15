# SealDraw web

The browser client for SealDraw V3. It uses the user's Lace extension and the [same-origin v1 service](../spec/seal-draw-api-v1.md). The protocol is specified in [spec/sealdraw-v3.md](../spec/sealdraw-v3.md).

## Network

The Cardano network is a build setting: `VITE_SEALDRAW_NETWORK` is `mainnet` or `preprod` (the default, used for staging). Units, explorer links, address checks, slot times and the wallet network check all come from it (`src/network.ts`). The service's `/context` must report the same network, magic, system start and pinned block, and Lace must report the same CIP-30 network ID (1 on mainnet, 0 on preprod) and, where it offers CIP-142, the same magic. Any mismatch disables signing. A preprod build shows a small "Test network" badge and units in tADA.

## Past releases

A preprod build has a read-only "Past releases" page (`#/past`) for the two retired releases that ran on the test network. It is built from `src/history/releases.json`, which is bundled at build time: the page makes no request and offers no signing. A mainnet build leaves both the page and the data out. Regenerate the file from the chain with `node scripts/history/snapshot.mjs` in `off-chain/`. Add `--check` to confirm that the committed file still matches the chain.

## Creating a draw

A creator chooses the ticket price (in ADA, up to 6 decimals), the sale length (1 hour to 7 days presets, or a custom length from 10 minutes to 30 days) and an optional ticket cap. Live Settings can only narrow those bounds. The close time is rounded to a whole second and leaves room to review and sign. After the close, a 10-minute seal window lets anyone add a contribution; refunds open 12 hours after the seal window ends if no winner was picked. The creator locks 14 ADA (prize seed 3, pot deposit 8, ticket list deposit 3); each ticket costs its price plus 3 ADA that stays with the ticket token.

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
wallet's own change address receives funds according to
[CIP-30](https://cips.cardano.org/cip/CIP-0030).

## When Lace is asked for collateral

Connection, reload, background updates and ordinary orders use spendable outputs only.
When the user selects a script action, SealDraw requests the separate reserve, verifies the combined set on chain and checks it again before and after signing. Only that review shows the amount at risk.

## Local checks

Use Node 22.17 or later. From the repository root run `just -f seal-draw-web/Justfile test`, then `just -f seal-draw-web/Justfile browser-test`. The second command includes the strict TypeScript and production build. It needs an installed Playwright Chromium browser. Use `SEALDRAW_SCREENSHOTS` to name an existing local directory for screenshots.

The browser checks use intercepted responses at a reserved invalid origin and a wallet shim. The fixture manifest is injected into a separate in-memory bundle. The suite checks the normal release bundle for test data. These checks provide no evidence of extension compatibility, script evaluation or live settlement.

`just -f seal-draw-web/Justfile dev` serves the app on loopback port 5197. Without the HTTP service it displays the unavailable state. No devnet or wallet emulator starts.

## Local ledger integration check

After `just build`, run `just -f seal-draw-web/Justfile test-integration`. This requires Node 22.17+, Playwright Chromium, OpenSSL with `-addext`, and a Python 3 with `chiavdf` for the proof (point `SD_PROVER_PYTHON` at it if `python3` lacks it). The browser builds into a temporary directory and connects to a random loopback HTTPS port. The service, transaction builder and verifier worker are real. The V3 release is applied from the blueprint on preprod parameters with the production seal and refund windows and a short proof (1,024 iterations). Two in-memory Ed25519 accounts supply a test CIP-30 interface, and Scalus evaluates and applies the compiled scripts. Settings, the factory, both reference scripts, the verifier's stake registration and balances are seeded. Only the test process controls time. The results archive is not part of this check: the local service serves an empty results feed. No wallet code enters the release bundle. Screenshots from this test show test data.

The run exercises all ten user actions over two draws. It checks auto-fill and manual fill, a lost response after delivery, proof restart, claim, refund, creator recovery and cancellation even after reclamation. It also checks that the ledger rejects an unsigned transaction and spent inputs. A proof can use a different number of checkpoints on each run.

## Integration gates

- Serve the client over HTTPS with the service at `/api/v1` under the same origin. Keep credentials and all operational keys outside this component.
- Build with `VITE_SEALDRAW_NETWORK` set to the service's network.
- Compute the deployment's SHA-256 independently from the canonical Manifest in the spec. Supply only its lowercase digest in `VITE_SEALDRAW_MANIFEST_SHA256` at build time. A missing or mismatched pin disables signing. Both reference scripts are pinned. The current Settings and factory references come from the live service for Create.
- Check the full response contract including exact HTTP statuses, wallet binding continuity, account changes, fresh outrefs, expiry, effects, reconciliation and rollback. Browser storage is scoped by a hash of the connected account and the deployment ID. It holds transaction tracking records, never signing keys or witnesses.
- The backend owns auto-fill, proof checkpoints and settlement. The browser reports observed progress and offers permitted wallet actions.
