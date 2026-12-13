# SealDraw web

[Open SealDraw](https://sealdraw.vercel.app/) or [check your Lace setup](https://sealdraw.vercel.app/#/wallet). The hosted build is read-only and cannot request transaction signatures or submit transactions.

This is the Preprod-only browser client. It uses the user's Lace extension and the [same-origin v1 service](../spec/steel-draw-api-v1.md). The [historical reviewer](https://seal-draw-preprod-review.vercel.app/) remains separate.

## Local checks

Use Node 22.17 or later. From the repository root run `just -f steel-draw-web/Justfile test`, then `just -f steel-draw-web/Justfile browser-test`. The second command includes the strict TypeScript and production build. It needs an installed Playwright Chromium browser. Use `STEEL_DRAW_SCREENSHOTS` to name an existing local directory for screenshots.

The browser checks use intercepted responses at a reserved invalid origin and a wallet shim. The fixture manifest is injected into a separate in-memory bundle. The suite checks the normal release bundle for test data. These checks provide no evidence of extension compatibility, script evaluation or live settlement.

`just -f steel-draw-web/Justfile dev` serves the app on loopback port 5197. Without the HTTP service it displays the unavailable state. No devnet or wallet emulator starts.

## Integration gates

- Serve the client over HTTPS with the service at `/api/v1` under the same origin. Keep credentials and all operational keys outside this component.
- Compute the deployment's SHA-256 independently from the canonical Manifest in the spec. Supply only its lowercase digest in `VITE_STEEL_DRAW_MANIFEST_SHA256` at build time. A missing or mismatched pin disables signing. The reference script carrier is pinned. The current Settings and factory references come from the live service for Create.
- Check the full response contract including exact HTTP statuses, wallet binding continuity, account changes, fresh Preprod outrefs, expiry, effects, reconciliation and rollback. Browser storage is scoped by a hash of the connected account and the deployment ID. It holds transaction tracking records, never signing keys or witnesses.
- Before opening any action, separately validate its exact evaluated transaction, real Lace review and network selection, submission and confirmed effects on the approved test deployment. Never advertise a capability before that gate passes. The backend owns auto-fill, proof checkpoints and settlement. The browser reports observed progress and offers permitted wallet actions.
