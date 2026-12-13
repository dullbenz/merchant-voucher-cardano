# SealDraw · private Preprod acceptance

**Release remains closed.** The release owner coordinates the live canary and the wallet holder approves each signature. This document does not authorize a public launch. Keep the historical reviewer and its evidence untouched.

## Deployment check

This checkout requires a new SealDraw deployment. The committed template is undeployed. The [retired pilot](seal-draw-preprod-setup.md) and the read-only historical reviewer are separate records. Use fresh operator and worker keys, funding and Settings. Do not use earlier outputs, private files, pins or sessions. The current release stays closed until its own verified manifest exists. An application redeploy cannot change the on-chain scripts.

## Operator and worker ceilings

**No funding is authorized.** The maximum under consideration is **180 tADA** for infrastructure. Both pools use new addresses and plain, confirmed outputs. Reprice every transaction using the current Preprod protocol and cost parameters. Pause for review if either ceiling or the 20 tADA operator floor cannot be met.

| Role | Maximum | Permitted allocation |
|---|---:|---|
| Bootstrap operator | 100 tADA | Two outputs of 95 + 5 tADA. Covers new Settings, the 2 tADA factory, the calculated carrier minimum and setup fees. |
| Worker | 80 tADA | Dedicated 75 + 5 tADA outputs. Covers the verification deposit, independent anchor, separate collateral and bounded checkpoint fees. |

Keep the carrier out of every participant wallet used in the pilot. At quote time the private runtime rejects the carrier payment credential and any wallet that offers its live reference output. It checks the final body again for a carrier spend or collateral use. Connecting to check a test balance stays available.

Creator and buyer use their own Lace test accounts and the [official faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/). No treasury allocation to users is included. Creation locks 14 tADA before fees. One order locks 8 tADA before fees. For script actions the user needs a separate reserve in Lace and sufficient test ADA for fees. Never ask for recovery words, keys or a signature outside the holder's wallet.

The [local fixture](../off-chain/src/seal-draw/chain/PILOT-BOOTSTRAP.md) uses synthetic inputs and different deposits. Do not use its amounts or transactions for the operator setup.

### Estimate before funding

The offline build using synthetic base addresses, default parameters and prior execution budgets estimated 70.218800 tADA locked and 1.430024 in fees. At 80 tADA this leaves 8.351176. At 95 it leaves 23.351176 and at 100 it leaves 28.351176. Plan for 100. The measured transaction bodies and live protocol parameters govern approval. Require at least 20 tADA remaining and reconsider the plan if the dry run changes. These estimates exclude any funding transfer fee, Lace fees and worker costs.

## Operator sequence

Use the [setup commands and confirmation format](../spec/seal-draw-pilot.md#91-setup-commands-from-off-chain-test-ada-only) for each step. The carrier key stays outside both signing processes. Use one approved signature per step, verify the exact body and wait for canonical readback before continuing. The release owner alone submits. The final verification run uses `--step all --write-manifest` with a new private file. Require `readRelease` and an independent pin before any pilot use.

1. Freeze the Git commit, lockfiles and SHA-256 of `blueprint/plutus.json` after `just build`. Cross-check magic 1, genesis start 1654041600, the canonical hash at height 5500000 from `off-chain/src/seal-draw/service/identity.ts`, a moving tip, era history, live parameters and V3 cost model against independent sources. Stop on disagreement. Use only a private same-origin HTTPS pilot with a durable outbox and restricted operators. No public access or shared-wallet mode.
2. Require the reviewed signing and verification tools and a dedicated S3 recipient before funding. Stop if the carrier payment credential equals the bootstrap or worker credential, or is available to any automatic signer. The operator dry build is in `off-chain/src/seal-draw/preprod/setup.mjs`. From `off-chain`, run the dry build in the approved operator environment with `node src/seal-draw/preprod/setup.mjs --env-file <owner-only-provider-file> --keys <owner-only-directory> --carrier-address <separate-preprod-recipient> --funding-tx <new-funding-hash> --out <new-private-directory> --ttl-min 120`. Require exactly two plain outputs at the new bootstrap address. The 95 tADA output funds S2 and the 5 tADA output funds S1. Independently record the worker's 75 tADA seed and 5 tADA collateral as full hash#index references from a confirmed transaction. Never assume any output indices. Check the four outputs, addresses and minimum depth of three. A successful dry build produces unsigned S1, S2 and S3 artifacts, a cost summary and a `planned-not-on-chain` manifest. It never proves confirmation. The operator’s S2 TTL is separate from the 180-slot wallet quote limit. Do not pass the brand-new deployment through an existing release writer without scope and identity checks.
3. **S1 Settings.** Launch a new independent Settings instance with the dedicated bootstrap key using the reviewed operator harness. Verify the unpaused NFT, script address, policy, token name, inline datum, authority, bounds and confirmed unspent output. Keep every previous deployment untouched.
4. **S2 factory.** Reserve a distinct operator key UTxO `b` for bootstrap. Run `applyFamily` in `off-chain/src/seal-draw/chain/apply.mjs` on the blueprint with `{bootstrapRef:b,settingsPolicy,settingsName,magic:1}`. Recompute F (factory) then P (draw policy), script hashes and testnet addresses. Keep `b` out of all coin selection until bootstrap. Never reuse a historical deployment. Use the inline factory script for bootstrap and subsequent creation. Spend `b` exactly once with the factory mint, one NFT whose name is hex UTF-8 `SEALDRAW/v1/factory`. Put that one NFT and ADA at F with inline `factoryState({drawPolicy:P,preset:1,remaining:8,admissionsEnd:lowerSlotStartMs+604800000})` and no reference script. Verify the separate S2 validity interval from the actual dry build. Evaluate, check effects and inputs, have the operator sign, then evaluate the final bytes and submit once. Wait for depth ≥3 and verified history before using the factory. Admission is bounded to eight creations over seven days. The application can limit its own canary to one draw. It cannot prevent other permissionless uses of a known active factory. Get explicit release-owner acceptance of that residual risk before minting it.
5. **S3 carrier.** Spend only the verified S2 ADA change outref, after S2 is confirmed. Use the applied V3 draw script at the separately controlled carrier address. Return ordinary change to the bootstrap address. Keep the carrier address, actual output index and tx hash. Require the exact script bytes and policy P from the confirmed output. Verify minimum ADA, the final signed size ≤16,384 bytes and fees. No application signer may spend the live carrier. The same dedicated bootstrap key signs S1, S2 and S3 individually. Reconcile each hash and all required effects at depth ≥3 before advancing. Never overwrite an unresolved setup plan.
6. Require the verifier to generate a **new** private manifest from the checked setup and canonical chain records. Never fill it by hand. Verify the deployment ID `seal-draw-preprod-` plus the first 16 lowercase hex characters of F, actual Settings identity, bootstrap reference and transaction, F, P, addresses, factory script CBOR and draw reference as `{txHash,outputIndex}`. Require three ordered confirmation records for S1, S2 and S3 with matching hashes, block evidence, valid execution, depth ≥3 and verified effects. An unresolved step keeps the release closed. Pin SHA-256 of compact recursively key-sorted JSON of `publicManifest(m)`, preserving array order. Compare `pin(m)` with `service/manifest.ts` independently and check `checkManifest`. Supply this same digest as the server pin and `VITE_SEALDRAW_MANIFEST_SHA256`. Current Settings and factory refs are live mutable data. Keep provider secrets, worker signing and recovery outbox server-side.
7. Before enabling restricted writes, connect the genuine provider, evaluator and submitter. Route `evaluateTransaction` over private [Ogmios JSON-RPC](https://ogmios.dev/mini-protocols/local-tx-submission/) or an equivalent approved Preprod evaluator. Match every result to its redeemer tag and index, rebuild with measured margins, verify the final signed body hash, size, validity window, collateral, fee and all effects. Require successful evaluation of the final script transaction bytes. Use the exact reviewed bytes once. Never submit over the wallet's own network transport. A failed or incomplete evaluation closes that action. For checkpoint selection enforce measured ≤4,720,000 memory, ≤2,820,000,000 CPU and ≤15,400 bytes with witness allowance. Stop on unfit steps. Do not turn a missing result into success.
8. Verify durable restart, independent expiry reconciliation, history indexing and rate limits. Begin with capabilities disabled. Permit only the private canary and only the actions under test. Quote from a fresh tip with 60–180 slots remaining, clipped to each phase. Never re-sign an unresolved hash. Public write access, a production randomness claim and deployment of this branch are outside this gate.

## Real wallet and settlement record

### Isolate the browser first

Preserve the owner-designated S3 recipient. Keep that entire wallet idle during the pilot, including transfers from other apps. Use a separate unsynced browser profile with genuine Lace and a new disposable test wallet. Never import the custodian's wallet, share a seed or automate a wallet approval. The [custody rule](../spec/seal-draw-pilot.md#93-reference-script-carrier-custody-and-recovery) also excludes the carrier key from the operator and worker hosts. Check this independently before S3. Browser profile separation alone cannot meet a host separation requirement.

1. With writes disabled, choose Network → Testnet → Preprod. Connect once, reload the same tab and check for the same account and a fresh balance check. Disconnect and reload to check that the app stays disconnected. No funds, collateral or signature are needed for this first test. A new tab starts disconnected. A refusal or changed account must stop restoration.
2. For the private signing run, use distinct disposable creator and buyer accounts. Check all payment credentials against the carrier, bootstrap and worker roles before approval. Use the official faucet for participants only. The holder handles wallet setup, unlocking, permission and transaction prompts privately as they arise. The operator monitors readbacks and runs the approved worker jobs. Never treat the public site's session as permission on the loopback origin.
3. Start with one order, one receipt and no optional contribution. A completed payout needs Create, Place order, Claim and Reclaim approved by the appropriate holders, with the worker handling fill and settlement. Use a separate draw for timeout recovery. Keep its worker limited to fill and wait for the on-chain refund time.

### Acceptance checks

- With the installed [Lace extension](https://www.lace.io/faq), use an isolated test account. Choose Network → Testnet → Preprod in the wallet and connect. Refuse mainnet and other testnets. Negotiate [CIP-142](https://cips.cardano.org/cip/CIP-0142) only when advertised. Require magic 1 when available. Always verify a fresh matching Preprod outref, address and value. An unfunded wallet stays pending. Record the version of Lace and browser, successful connection and one declined signature. No screenshot of wallet secrets or personal data.
- Creator reviews and signs **Create** in Lace. Verify 14 tADA locked, the fee, change, Settings, F decrement and distinct pot and node. Buyer reviews and signs **Place order** for 8 tADA before close. Worker pays for **Fill** or holder explicitly reviews a self-fill. Confirm the actual receipt unit at the buyer's address. The first on-chain index 0 displays as ticket #1.
- C is the Create lower-bound time plus 900 seconds. In [C,C+180 seconds) a holder may separately sign **Contribute**. Zero contributions is valid. At or after C+180 seconds the worker performs merge, begin, independently evaluated progress transactions, settle and sweep. Record each hash, budget, fee, inclusion slot, depth, checkpoint, winner and outputs. The 1,024-iteration test makes no timing or unpredictability guarantee.
- Winning holder signs **Claim** after sweep. Verify actual payout of 3 + 5 × issued tADA to that receipt address and the receipt burn. Losing receipt holders may retire them while the claimed pot exists. Creator separately signs **Reclaim**. If the pot is still open at C+7,200 seconds, use the receipt holder's **Refund** instead, verify 5 tADA per ticket, close the fully refunded node and reclaim reserves. An unfilled order is separately cancellable even after reclamation.
- Capture only redacted operator evidence. Report genuine extension and chain acceptance only after reconciling the exact signed hashes with canonical Preprod history, valid contract result, depth ≥3 and script-specific historical effects. A lost response keeps the original hash pending. Require a second synchronized source and current inputs before authorizing any rebuild. A local shim, a historical reviewer transaction, inclusion alone or a clock cannot pass this gate.

### Early refund evidence

The [historical record](evidence.md#not-run-on-preprod-3) says both buyer restrictions were evaluated on the settlement fixture. Early refund was time-barred on the historical timeout fixture. The old buyer list does not apply to the current order and permissionless fill protocol. Keep the 48 confirmed transactions unchanged.

On a separately approved **new timeout draw**, the release owner coordinates an evaluation-only checkpoint after a confirmed fill and before the refund deadline R = C + 7,200 seconds. The receipt holder keeps the receipt unspent. Prefer a check shortly after fill while the pot remains Open. Record the date, new revision and pin, draw ID, live slot, exact validity interval strictly before R and the specific evaluator outcome privately. No signature or submission for this check. Confirm inputs remain unspent. The ordinary planner refuses early requests locally. A planner rejection, provider error, expired input, or the current create-only evaluator cannot establish the refund validator result. Require separate reviewed evaluation support for this protocol before recording the result. If the window closes, mark it missed. Only the holder approves a legitimate refund at or after R while the pot remains Open. Publish any future evidence separately from the historical record.

## Stop and recover

Switch to exits-only on a pilot failure where the chain is trusted. Disable signing entirely if identity or script pins disagree. Stop new admissions and new worker jobs. Preserve the signed outbox, manifests, block evidence and worker checkpoint state. Follow each outstanding hash and any rollback before resuming. Do not reissue a different transaction on ambiguous delivery. Keep the authenticated carrier, exit tools and funds available through all claims or refunds. Never assume that stopping HTTP revokes the factory or undoes confirmed transactions. Revert only the application release, leaving the separate reviewer and other deployments unchanged.

## Owner-operated loopback canary

For a separate Mac and operator host, use the [private participant adapter](seal-draw-participant.md) only after its release checks. The single-machine listener below remains local to its host.

Use Node 22.17+, the pinned Mesh dependencies, Python 3 and the pinned Aiken CLI on PATH. From a clean checkout with dependencies installed, run the following. Use an owner-only provider file and state directory, the owner's verified S1–S3 manifest and an independent digest. The browser build receives only the digest. Keep the operator, worker and browser processes separate.

```sh
export SD_MANIFEST=/absolute/path/to/manifest.verified.json
export SD_PROVIDER=/absolute/path/to/provider.env
export VITE_SEALDRAW_MANIFEST_SHA256='REPLACE_WITH_INDEPENDENT_64_HEX_PIN'
export SD_WORKER_SEED_REF='<worker funding hash>#<75 tADA output index>'
export SD_WORKER_COLLATERAL_REF='<worker funding hash>#<5 tADA output index>'
export SD_STATE="$HOME/.local/state/seal-draw/$VITE_SEALDRAW_MANIFEST_SHA256"
export SD_TLS_CERT=/absolute/path/to/trusted-loopback-cert.pem
export SD_TLS_KEY=/absolute/path/to/owner-only-loopback-key.pem
export SD_WEB_DIST="$PWD/seal-draw-web/dist"
just build-on-chain
just -f seal-draw-web/Justfile build
cd off-chain
node --import tsx src/seal-draw/preprod/canary.mjs check
node --import tsx src/seal-draw/preprod/canary.mjs evaluate
node --import tsx src/seal-draw/preprod/canary.mjs disabled
```

The optional `evaluate` command uses the two **public** worker funding outputs before their first spend, calculates an unsigned Create, verifies both redeemers on the Preprod evaluator and exits. It reads no signing key, offers no transaction submission and cannot establish a Lace signature. Skip this diagnostic once those inputs have changed. The server checks the live carrier, deployment pin, Settings, current factory, applied blueprint and Preprod identity. Only a loopback HTTPS listener at `https://127.0.0.1:38451` is supported. Use a certificate trusted by the owner's browser for IP 127.0.0.1. Do not publish or tunnel this listener.

Check the read-only app with genuine Lace. Stop the server with Ctrl+C before changing modes. For an explicitly approved, supervised acceptance session only, start the same command in `open` or `exits` mode with the extra per-process approval below. Every browser action still requires its own valid Lace witness. This process has no worker secret.

```sh
SD_APPROVE_PREPROD="$VITE_SEALDRAW_MANIFEST_SHA256" node --import tsx src/seal-draw/preprod/canary.mjs open
```

### One draw per worker approval

From a separate shell in `off-chain`, supply the same SD_PROVIDER, SD_MANIFEST, SD_STATE, SD_WORKER_SEED_REF, SD_WORKER_COLLATERAL_REF and VITE_SEALDRAW_MANIFEST_SHA256. Set DRAW to the 48-hex draw ID from the confirmed creator transaction. Only the worker shell receives SD_WORKER_MNEMONIC_FILE, the path of the release owner's private, disposable test worker credential. This key must derive the owner of the pinned worker funding outputs. Never use a buyer, creator or bootstrap key here. The observer needs no signer.

```sh
node --import tsx src/seal-draw/preprod/worker-canary.mjs observe "$DRAW"
SD_APPROVE_WORKER="$VITE_SEALDRAW_MANIFEST_SHA256:$DRAW:fill" node --import tsx src/seal-draw/preprod/worker-canary.mjs fill "$DRAW"
# Only at or after seal end for the settlement draw
SD_APPROVE_WORKER="$VITE_SEALDRAW_MANIFEST_SHA256:$DRAW:settle" node --import tsx src/seal-draw/preprod/worker-canary.mjs settle "$DRAW"
```

Fill approves one waiting order. A holder may also use the permissionless Fill action in Lace. Settle permits merge, begin, verified progress, settlement, sweep and stale verification disposal for this draw. It cannot fill, contribute, claim, close, refund or reclaim. Both modes verify the exact planned outputs, the exact independently verified worker collateral outref, inputs, change, net cost, 180-slot maximum interval and signed budgets. Each action is checked again by the live evaluator. Only the explicit 75 tADA seed and plain returns from previously confirmed worker transactions in this release may fund new steps. The carrier outref, other deposits and script-bearing outputs are excluded independently. The legacy single-draw CLI stops at 48 tADA cumulative fees, 52 recorded actions or 105 minutes per invocation. The separately supervised public scheduler instead uses the [live worker funding policy](../spec/seal-draw-pilot.md#public-worker-funding). It requires a new approval bound to the verified manifest digest and the suffix `:confirmed-inputs-v1`. Preserve the journal across restarts. Do not reset totals, grant additional funding or run two signers. Its journal and lock cover one release in one private directory. The UI shows worker status unknown because no heartbeat is injected. For the separate timeout draw use Fill only, wait until C + 7,200 seconds, then the receipt owner signs Refund in Lace. Sign Close after all receipts have been refunded and Reclaim as the creator. A competing permissionless settlement can still prevent that timeout.

Retain the API and worker journals across restarts. The worker records the original hash and unsigned body before the sole submit attempt. It waits for matching canonical outputs, a valid contract and depth three before another action. No automatic retry or replacement on ambiguous delivery. Check the recorded process has ended before clearing a stale lock. If necessary restart the same worker mode with the same directory to observe the recorded hash. The web journal is private and may contain signed bytes. No automatic outbox drain in this launcher. A missing independent second source leaves ambiguous expiries blocked. Record the original hash and reconcile through the release owner before any retry.
