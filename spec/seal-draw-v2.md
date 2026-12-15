# SealDraw V2 (TEST-ADA, Preprod only)

V2 is a separate deployment beside the pilot (spec/seal-draw-pilot.md). The
pilot's validators, hashes, outputs, claims, refunds, reclaims and history are
unchanged: `seal_draw` and `seal_draw_factory` compile from the same, unedited
sources. V2 adds `seal_draw_v2` and `seal_draw_factory_v2`
(on-chain/lib/seal_draw/v2.ak).

## What changes

| | Pilot (preset 1) | V2 (preset 2) |
|---|---|---|
| Factory | Spent by every Create; `remaining` counts 8 down | One-shot token, **referenced** by Create, never spent (its spend handler always fails) |
| Lifetime count | 8 draws per deployment | None |
| Admission expiry | Bootstrap + 7 days, enforced on chain | None; new draws stop only through V2 Settings `pause_new_draws` |
| Concurrent Creates | One per factory state | Unlimited: each Create spends only the creator's own seed |
| Tickets per draw | `max_issued = 8` | Optional creator cap `maxIssued` in `[1, 2^24]`; when omitted, the `2^24` encoding bound (no business cap) |
| Factory datum | `{draw_policy, preset, remaining, admissions_end}` | `{draw_policy, preset}` |

Everything else is the pilot's code, called unchanged: price 5 tADA, receipt
3 tADA, seed 3 tADA, pot deposit 8, node deposit 3, verify deposit 12;
iterations 1024; sale 15 min, seal 3 min, refund 120 min after close; Fill,
Contribute, Merge, Begin, Progress, Settle, Discard, Sweep, Claim, Refund,
Close, Reclaim, Cancel, BurnLosing; the one-receipt-per-transaction mint and
burn rules; `script_inputs_are`; indexed outputs; the SEALDRAW/v1 encodings.
Every accumulator, root and verify name includes the policy ID, so V1 and V2
values cannot be confused; draw IDs derive from a spent seed out-ref, so they
are unique across both.

## Bounds, proved rather than chosen

- **Ticket index.** A receipt name stores the zero-based index as `be3`
  (`encoding.receipt_name`), so the last index is `2^24 − 1 = 16,777,215` and a
  draw issues at most `2^24 = 16,777,216` tickets. Fill names ticket `sold`
  and requires `sold < max_issued ≤ 2^24`, so it never asks the encoder for
  `2^24` (`from_int_big_endian` would fail, not wrap). Tests:
  `v2_fill_last_encodable_ticket`, `v2_fill_past_encoding`,
  `v2_receipt_index_round_trip`, `v2_receipt_name_overflow`.
- **Counts.** Node digest and transcript root use `be4(sold)`, wider than the
  index.
- **Value.** The largest node holds `3 + 2^24 × 5` tADA =
  83,886,083,000,000 lovelace, below the ledger's 2^64 − 1 per output
  (`v2_node_value_bound`). Claim pays `seed + total × price`, the same bound.
- **Per transaction.** Fill, Refund, Claim, Sweep, Close, Begin and Settle
  touch a fixed number of states and hash fixed-width fields; nothing
  iterates over tickets. Cost does not grow with `sold` (to be measured, gate
  A13 below).

## What grows with tickets (not per transaction)

- Fills of one draw are serialized on its node; the worker chains them.
- Each refund is one transaction on the node; refunds have no deadline.
- Orders carry no filler fee (unchanged); a filler pays the network fee. The
  worker spends only real available tADA and checks each transaction; there is
  no lifetime cap.

## Coexistence and rollback

- Separate V2 factory (new bootstrap out-ref), V2 draw policy, V2 Settings
  NFT, V2 reference-script carrier and V2 manifest. Nothing V1 is touched.
- The app pins both manifests, routes every action by the draw's policy ID,
  creates only under V2, keeps every V1 exit signable and rejects a
  transaction mixing V1 and V2 inputs.
- Rollback: pause V2 Settings (propose, wait the recorded apply delay,
  apply). Existing V2 draws keep every exit; refunds need no operator.

### Release identity and routing

- A manifest's release comes from its pinned `release.blueprintTitles`:
  `seal_draw.seal_draw` with `seal_draw_factory.seal_draw_factory` (or no
  titles, as in the pilot's record) is release 1; `seal_draw_v2.seal_draw_v2`
  with `seal_draw_factory_v2.seal_draw_factory_v2` is release 2. Any other pair
  is refused. Release 2 decodes the factory as `{draw_policy, preset}` and
  requires `preset = 2`; it publishes no `remainingCreates` or
  `admissionsEnd`, and its public `factoryMode` is `"referenced"`.
- The service serves one current release and the older releases whose digests
  are in `config.legacyManifestDigests`. Releases may not share an ID, policy,
  factory or digest. Every draw read, intent, witness, job and positions page
  is routed by `deploymentId`; a draw is found under at most one release (draw
  IDs come from a spent seed) and a reader reporting it under another release
  is an error, never a fallback.
- The browser pins the current release with `VITE_SEALDRAW_MANIFEST_SHA256`
  and older ones with `VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S`
  (comma-separated). Every request names its `deploymentId`. The quote is
  reviewed against that release's addresses, policy, factory, preset and
  digest, and checked again just before and after Lace signs. A release the
  service serves but the build does not pin is never signed for.

### Legacy phases (operator-chosen, no timer)

An older release never takes a new Create. The operator moves it through two
explicit phases:

| Phase | New Create | New order | Fill of placed orders | Contribute, settlement jobs | Cancel, claim, refund, close, reclaim, receipt cleanup |
|---|---|---|---|---|---|
| `drain` (default) | refused | until the draw's own on-chain close | yes | yes | yes |
| `recovery` | refused | refused | yes | yes | yes |

In `drain`, open pilot draws keep selling until their own close and then seal,
prove and settle as before; no draw is cut short. The operator switches to
`recovery` once draining is complete; a quote for an order made before the
switch is refused at the witness step with `writes_paused`. The global write
mode (`exits`, `disabled`) still applies on top of either phase.

### Pagination

Draw lists and wallet positions are walked to the end, never truncated. The
positions cursor is `<first 16 hex of the release's manifest digest>_<reader
cursor in base64url>`, at most 128 characters of `[A-Za-z0-9_-]`. Releases are
walked in order (current first); a release's last page is followed at once by
the next release's first page. A cursor naming a release no longer served is a
412 `release_digest_changed`; a malformed one is a 400; a reader cursor too
long to encode is an error, not a dropped page. The browser walks every served
release's draw list with `?deploymentId=` and fails visibly on a repeated
cursor or an unbounded walk.

### Runtime composition and launch configuration

`off-chain/src/seal-draw/preprod/releases-service.mjs` is the entry point that
serves several releases from one process (loopback `127.0.0.1:18793`). Each
release is connected, applied (`applyFamily` for release 1, `applyFamilyV2`
for release 2) and verified on its own:

| Variable | Meaning |
|---|---|
| `SD_CURRENT_MANIFEST`, `SD_CURRENT_PIN` | Manifest path and its SHA-256 for the current release |
| `SD_LEGACY_RELEASES` | `path\|pin\|phase` entries joined by `;`; phase is exactly `drain` or `recovery` |
| `SD_APPROVE_PREPROD` | Comma list; a non-disabled mode needs every served pin listed |

- A missing or malformed current path or pin, a manifest whose digest is not
  its pin, or a current release that fails to connect **disables that release
  only**. Older releases keep serving reads, history, positions, archives,
  intents, witnesses and jobs, including an intent already in flight. The
  same holds for an older release: a bad entry drops only that entry.
- A repeated pin, an unknown phase or no verifiable release at all stops the
  launch. There is no timed fallback: a release is either verified now or
  not served.
- Workers, archives and wallet history run per release; one release failing
  marks the combined wallet history `partial` (or `unavailable` if all fail)
  and never blocks another release's worker tick.
- Without configured older releases the service keeps its original behaviour:
  a failing reader fails closed.

### Preprod setup of V2 (unsigned, then verified)

`setup.mjs --release 2` builds the same three unsigned steps as the pilot from
a fresh two-output funding transaction: S1 V2 Settings, S2 the V2 factory
token with inline `FactoryV2 {draw_policy, preset 2}` (kept inside the same
validity window as the pilot's S2 so a stale body cannot be signed late), S3
the V2 draw reference script at the dedicated carrier key. Without
`--release` the pilot's output is unchanged. `sign.mjs` is release-agnostic.
`verify.mjs --write-manifest` writes a V2 record only after every step is
confirmed at depth >= 3 **and** the family is re-applied from the blueprint
(release taken from the draft's titles) with the same factory hash, script,
addresses, draw policy, FactoryV2 datum and public-manifest pin.

Offline estimate (Mesh default parameters; S2 uses the pilot factory's
measured units, so its fee is re-evaluated by Preprod in the real dry run),
95 + 5 tADA funding:

| | S1 Settings | S2 factory | S3 carrier | Total |
|---|---|---|---|---|
| Fee (lovelace) | 310,853 | 228,066 | 845,741 | 1,384,660 |
| Locked (lovelace) | 1,500,000 | 2,000,000 | 67,343,750 | 70,843,750 |
| Bytes with one witness (limit 16,384) | 3,297 | 1,406 | **15,688** | |

Reserve kept by the bootstrap key: 27,771,590 lovelace (floor 20,000,000).
Applied V2 scripts: draw 15,387 bytes, factory 806 bytes. **S3 has 696 bytes
of headroom** under the ledger limit; any growth of the V2 draw validator must
be re-measured, and the 16,384-byte guard is never relaxed.

### Same-URL production upgrade (two pinned manifests)

`P1` is the pilot pin (`243baca2…`, the one `judge.mjs` and
`judge-worker.mjs` hard-code); `P2` the verified V2 pin.

**Configuration and CI guards (in Git).**
- `seal-draw-web/scripts/release-pins.mjs` holds `RETAINED_PINS` (today `P1`).
  An app build whose current pin is not retained must keep every retained pin
  as a legacy pin. The workflow input `legacy_manifest_sha256s` must equal the
  `sealdraw-app` environment variable `SEALDRAW_PUBLIC_LEGACY_PINS` (same
  set). Malformed, upper-case, blank or repeated entries fail the build;
  the browser would otherwise drop them silently.
- `public-site.sh app` exports the checked list as
  `VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S` and, before upload, checks that the
  built bundle embeds the current and every legacy pin. Push builds carry no
  pins; the reviewer site is unchanged.
- After deploy, `smoke.mjs` (`SEALDRAW_EXPECT_LEGACY_PINS`) requires each
  older release to be served once, match its pin, have a `drain` or
  `recovery` phase, never offer create, and keep every exit (`cancel`,
  `claim`, `refund`, `close`, `reclaim`, `burnLosing`). It accepts a V2 current
  deployment (referenced factory, no admissions). Existing single-pilot
  releases (current `P1`, no legacy pins) behave as before.
- Once the first V2 draw exists, add `P2` to `RETAINED_PINS` in a reviewed
  commit, so no later build can drop V2's exits either.

**Operator readiness (inspected, not deployed).**
- `releases-service.mjs` listens on `127.0.0.1:18793`; Caddy must switch from
  `judge.caddy` (18791) to `releases.caddy` (identical except the port).
- It takes `api.lock` in `SD_STATE` and writes a new journal
  `releases-<pins>.jsonl`; it does not read the pilot's `<P1>.jsonl`. Intents
  quoted by `judge.mjs` and not witnessed before the switch cannot be
  delivered afterwards (nothing is lost; the participant re-quotes). Hashes
  already submitted must be reconciled from the old journal, never resent.
- Worker status and V2 Create come from per-release heartbeats
  (`SD_WORKER_HEARTBEATS=P2|/abs/v2.json;P1|/abs/pilot.json`). Without a
  strictly `online` V2 heartbeat (below), V2 Create is not advertised, a
  create intent gets `writes_paused`, and a create already witnessed is
  refused again at delivery. Every other V2 action and every pilot flow stay
  open: there is no exits-only fallback. `exits` mode remains a global,
  operator-chosen switch and is never applied automatically. The `--open`
  smoke needs every action and `online`, so it cannot pass until the V2
  worker is ready. That is intended: activation waits for the worker.

**Operator workers, one per release** (`judge-worker.mjs`,
`worker-health.mjs`). Inspected and tested offline; nothing deployed.
- `SD_WORKER_PIN` selects the release (default `P1`, so the live pilot
  worker's configuration is unchanged). The pin must be the app's current or
  a legacy pin. Run approval is per pin: `SD_APPROVE_SCHEDULE=<pin>:confirmed-inputs-v1`
  and, optionally, `SD_APPROVE_SEAL=<pin>:1500000`.
- Inputs and collateral are partitioned by key. Each release worker has its
  own key, its own 75 tADA seed and 5 tADA collateral (`SD_WORKER_SEED_REF`,
  `SD_WORKER_COLLATERAL_REF`, depth ≥ 3), its own ledger `<pin>-worker.json`
  and its own lock (`worker.lock` for `P1`, `worker-<pin>.lock` otherwise).
  A non-pilot worker must list the other workers in
  `SD_PEER_WORKER_ADDRESSES` and refuses to start if one shares its key; it
  also never fills an order owned by a peer key. With `SD_WORKER_LOCKS`
  (an absolute directory shared by all workers) a second lock per payment
  key makes two processes on one key impossible. The service refuses every
  worker key as a participant (`SD_WORKER_ADDRESSES`, comma-separated) and
  refuses to start if two workers share a key. Within one process the loop
  is serial and waits for each hash to confirm, so collateral is never used
  by two pending transactions.
- Heartbeat v2: `{v:2, pin, release, ms, running, funded, following,
  followingSince}`, written atomically, mode 0644, at most 512 bytes, never
  group- or other-writable. `online` (strict) requires all of: the right pin;
  fresh (< 90 s, not in the future); running; funded (reserved collateral and
  ≥ 14 tADA of approved confirmed inputs: a 12 tADA verification deposit
  plus fees); and not following one unconfirmed hash for more than 10
  minutes. Anything else is `paused` or `unknown`, and Create stays closed.
  The pilot's earlier heartbeat (no `v`) still shows `online` in `judge.mjs`
  but never opens a Create gate.
- Transient provider failures do not stop a worker. Transient means: no
  HTTP response (in Node, MeshSDK's `parseHttpError` throws
  `ReferenceError: XMLHttpRequest is not defined`), a network error code,
  or 408, 425, 429 or 5xx.
  - The failure is retried with 2–60 s backoff, but only in the read
    stages `read_tip`, `scan`, `reconcile`, `choose` and `select_inputs`.
  - Each retry writes a not-ready heartbeat, so V2 Create closes until the
    worker reads again.
  - A failure in `execute` stays fatal: it may follow a submission, and it
    is reconciled from the ledger on restart.
  - The unit restarts on any other exit.
- A V2 worker needs a new key and 75 + 5 tADA. That funding is a separate
  owner approval and is not part of the 95 + 5 tADA V2 setup.

**Least-risk cutover recipe** (each step has a stop condition):
1. V2 setup verified to a record; `P2` independently recomputed. Stop if not.
2. On the VPS, a separate `SD_STATE` directory for the new service; start
   `releases-service.mjs disabled` with `SD_CURRENT_MANIFEST`/`SD_CURRENT_PIN`
   = V2 and `SD_LEGACY_RELEASES=<pilot path>|P1|drain`, alongside `judge.mjs`
   (different port). Stop unless its startup line shows both releases
   `served: true`.
3. Pause writes: restart `judge.mjs disabled`. Wait longer than the 3-minute
   quote validity, then reconcile every pending hash in `<P1>.jsonl` to
   confirmed or expired.
4. Switch Caddy to `releases.caddy` (validate, then reload) and stop
   `judge.mjs`. Routed smoke against the package with `SEALDRAW_EXPECT_PIN=P2`
   and `SEALDRAW_EXPECT_LEGACY_PINS=P1`. On failure, switch Caddy back to
   `judge.caddy` and restart `judge.mjs`: nothing V2 exists on the app yet.
5. Set `SEALDRAW_PUBLIC_PIN=P2` and `SEALDRAW_PUBLIC_LEGACY_PINS=P1`, then
   dispatch the app workflow with `manifest_sha256=P2` and
   `legacy_manifest_sha256s=P1`. The workflow's post-deploy smoke checks both.
   Tabs from earlier builds fail closed until reloaded; they never sign for a
   release they do not pin.
6. Only after separate approval: restart the service `open` (or `exits`) with
   `SD_APPROVE_PREPROD=P2,P1` and `SD_WORKER_HEARTBEATS` naming both
   workers. The pilot worker keeps running with its configuration unchanged
   plus `VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S=P1`. V2 Create opens by
   itself only once the separately funded V2 worker (step 7) beats `online`.
7. After the V2 worker funding is approved and confirmed: start
   `judge-worker.mjs run` with `SD_WORKER_PIN=P2`, its own key, state, ledger
   and absolute heartbeat path, plus `SD_PEER_WORKER_ADDRESSES=<pilot worker>`.
   Then run the `--open` smoke with `SEALDRAW_EXPECT_PIN=P2`. Stop the V2
   worker to close V2 Create again: within 90 s its heartbeat is stale and
   no other flow changes.

**Rollback without removing anything.** Once V2 has any draw, V2 stays in
the service and in every build. To stop new V2 draws, pause V2 Settings
(`pause_new_draws = true`, propose then apply with the V2 bootstrap key;
setup uses apply delay 0). Create then fails at evaluation, and Settings is
read only by Create, so every V2 draw keeps its orders, fills, settlement and
exits. The pilot stays served as `drain` or `recovery`. Never remove V2 from
`SD_CURRENT_*`, never ship a build without `P2` or `P1`, and never use a
deliberately broken pin to disable a release. Those paths would hide exits
that holders need. Before any V2 draw exists, the pre-cutover path in step 4
(back to `judge.caddy`) is the only full rollback.

### Funding from one owner transfer (S0, Preprod only)

The 95 + 5 tADA two-send path and the one-transaction `--funding-tx` path are
unchanged. When the owner can send only one lump amount (possibly more than
authorized), `preprod/splitter.mjs` builds an unsigned, independently
reviewed S0 from a separate intake key. S0 pays the factory and Settings
seeds and, optionally, the worker's exact 75 + 5 tADA. Principal plus the
actual fee (≤ 0.5 tADA) stay within the authorization. The surplus goes
either to an owner-approved recovery address (typed twice, never inferred
from the sender) or into one plain change output at the intake key. A later
recovery may spend only that output. Setup and the worker take S0's outputs
unchanged.

Worker-only mode (`splitter.mjs worker`) is for funding the V2 worker after
V2 Settings, factory and carrier already exist. It pays exactly 75 + 5 tADA to
the worker plus the surplus, and needs no Settings or factory. The smallest
single transfer is 81.5 tADA. `s0-sign.mjs` signs a reviewed S0 or recovery
offline with the intake key only. It is testnet-only, re-reviews the bytes
against the keys and re-typed approvals, and keeps a durable journal per
input.

`splitter.mjs worker-all` is opt-in (`--approve-all-to-worker <worker>`). It
sends an exactly authorized transfer entirely to the worker. There is no
policy ceiling on the amount; today's transfer is 2,000 tADA. The only upper
bound is the ledger's total lovelace supply. `#0` is 5 tADA of collateral
and `#1` is the rest less the fee (≤ 0.5 tADA). There is no other destination. The worker opts into that exact
seed with `SD_WORKER_SEED_LOVELACE`. Without it, the seed must still be
exactly 75 tADA. See [the S0 splitter](../docs/seal-draw-s0-splitter.md).

### Local dual-release harness

`just -f devnet/Justfile seal-draw-dual-replay` (TEST-ADA, takes over 2 hours
because it waits for the real refund window) deploys release 1 and release 2
side by side on a throwaway Yaci devnet. It refuses any endpoint that is not
loopback with an explicit port, any chain whose magic is not 42 (and
explicitly Mainnet, Preprod and Preview), protocol versions other than 11,
and every request to another origin or redirect
(`off-chain/src/seal-draw/devnet/local-guard.mjs`). It covers V1 drain and
recovery (placed orders filled, a new order refused by phase, cancel), 9 V2
creations on one referenced factory (two built on the same factory state and
delivered together; the factory UTxO is checked unchanged), a creator cap of
2, 9 tickets from three buyers with a stale-fill and a resubmission refused
by the node, the V2 payout of 48 tADA to the winning receipt's holder, the
V1 and V2 timeout refunds, close and reclaim of every draw, and per-action
budgets measured by the node. Evidence: `off-chain/build/seal-draw-dual-*.json`.

## Gates

Validator (`aiken check`): the `v2_*` tests in `lib/seal_draw/v2.test.ak` and
every pilot test unchanged; V1 blueprint hashes byte-identical to the pinned
manifest. Devnet (isolated ports, distinct disposable keys): >8 creations,
≥9 issued tickets, real winner payout, timeout refund, replay and concurrency
rejections, measured fees, sizes and budgets, preserved V1 actions.
