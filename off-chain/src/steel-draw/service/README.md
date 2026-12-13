# Steel Draw service core (API v1)

The chain-independent part of the Steel Draw pilot HTTP service: request
validation, sessions, idempotency, quotas, quote windows, the transaction
lifecycle, durable state and the `/api/v1` handler. The canonical wire
contract is `spec/steel-draw-api-v1.md`; where older fixtures
(`../fixtures/v1`) disagree, the spec wins. The browser integration test uses the actual service against a local Scalus ledger. The separate Yaci replay exercises the pilot scripts independently of this HTTP service.

## Modules

| File | Role |
|---|---|
| `app.ts` | `createApp(deps)`: node:http handler for every v1 route; origin/session/CSRF checks, identity gate, write mode, boundary checks of adapter output, no-store headers, redacted logging |
| `ports.ts` | Injected interfaces: `ChainReader`, `TxBuilder`, `Submitter`, `Clock`, `LogEvent`; the v1 `Preset`, `Deployment`, `Output`, `BuiltIntent` shapes |
| `manifest.ts` | v1 `Manifest`, its SHA-256 digest (compact JSON, keys sorted recursively), deployment shape checks, exit actions |
| `schema.ts` | Strict validators for every request body and query (unknown fields rejected, 64 KiB limit, 48-hex draw IDs) |
| `errors.ts` | Error envelope and code → status mapping (400 … 503, Retry-After) |
| `identity.ts` | Pinned Preprod identity (same values as `../../review.ts`) and slot ↔ time |
| `session.ts` | Anonymous sessions, `__Host-` cookie, CSRF token, wallet bindings, multi-page wallet scans |
| `idempotency.ts` | (deployment, session, operation, key) + sha256 of canonical JSON; replay or 409 |
| `ratelimit.ts` | Token buckets: 30 reads/min/IP, 5 builds/min/session, 20 other writes/min/session, 2 live unsigned intents/session |
| `validity.ts` | Quote window `[lower, upperExclusive)` per action and phase; 60 s headroom rule |
| `lifecycle.ts` | Pure intent/tx state machine; rebroadcast rules; v1 status/effects/recovery projection |
| `store.ts` | Transactional store interface, `MemoryStore`, `FileStore` (fsynced JSON-lines journal) |
| `delivery.ts` | Outbox delivery, observation of the original hash, restart drain |

## What is injected

`createApp({ config, chain, builder, submitter, clock, store, log?, workerStatus?, writeMode? })`.

- `config.network` must be `"preprod"` (anything else throws at startup);
  `config.origin` must be an exact https origin; `config.manifestDigest`
  (optional) is the independent release pin.
- `workerStatus()` → `"online" | "paused" | "unknown"` (legacy
  `"running"`/`"absent"` are mapped). Absent hook → `"unknown"`.
- `writeMode()` → `"open" | "exits" | "disabled"` (default `"open"`). Exits
  allows only cancel, claim, refund, close, reclaim and burnLosing. A stale or
  untrusted chain, or no verified deployment, is always `"disabled"`.

### Ports (what adapters must return)

- `deployment()`: the existing DTO with `admissionsEnd` as an exclusive
  **slot**, plus `policy`, `scriptHex` (`"70" + policy`), `factoryHex`
  (`"70" + factory hash`), `factoryUnit` (factory hash +
  hex("STEELDRAW/v1/factory")), `scriptRefs` (exactly one carrier ref),
  `settingsRef` (or null), and `preset` as the exact v1 `Preset` (`id` a
  string such as `"1"`, amounts as decimal strings, counts/seconds as
  integers). `manifestDigest` must equal the recomputed digest, else the
  deployment is not served. `presetIds` is ignored. Capabilities are filtered
  to known v1 actions; `create` is offered only with a `settingsRef`. The wire
  `admissionsEnd` is the ISO time of that slot (the browser compares it to the
  factory datum's POSIX deadline).
- `listDraws()`: flat, complete v1 `Draw` records of the requested
  deployment (without `tip`; the service adds it and filters
  `admissibleActions` by capability and write mode). Phases: `sale`, `seal`,
  `verifying`, `settled`, `claimable`, `claimed`, `refund`, `closed`.
- `getDraw()`: `stateRef` = the pot ref (last pot output when archived),
  `facts`, and `view` with the remaining Draw fields including `nodeRef`. The
  service adds `id`, `deploymentId`, `closeSlot`/`sealEnd`/`refundAt` and
  their ISO times, `admissibleActions` (from facts at the tip, capability and
  write mode; none without a pot) and `tip`.
- `positions()`: v1 `Order[]`, `Receipt[]`, `CreatorDraw[]`, `Tx[]` and
  `nextCursor`. The service adds `deploymentId` and ISO `asOf` and filters
  `actions`.
- `txStatus()`: `effects` is `"verified"` only after the reader checked the
  historical outputs; absent or anything else is shown as `"pending"`. The
  service never infers verified from inclusion. Past validUntil, a
  `secondSource` is required for any rebuild.
- `build()`: v1 `Output`s in ledger order, `expectedEffects {drawId,
  description}` (extra keys are dropped; `drawId` must equal `params.drawId`
  except for create), signed decimal `walletNet`, `totalCollateral` (null →
  `"0"`), and inputs/signers in body order. A malformed result is a 503.
  `wallet.utxoRefs` excludes reserved collateral.
- `assemble()`: `txHash` must equal the stored body hash.

## Sessions, bindings and wallet scans

- `GET /context` starts the session and returns its stable `csrfToken` in the
  body (and the `X-CSRF-Token` header).
- `/wallet/check` pages of ≤ 50 UTxOs form a scan. A page is final when
  `finalPage: true`, or, if `finalPage` is omitted, when it carries fewer than
  50 UTxOs. A full page without `finalPage` returns `nextCursor`; the client
  sends the next page (possibly empty) with that one-time cursor. A scan lasts
  5 minutes, at most 40 pages, and must keep the same network, change and
  receive addresses (else 409 `wrong_account`). Only the first page of a scan
  takes a write-quota token.
- The final response covers the whole snapshot: `verified` only if every
  UTxO matched and there is at least one; empty → `awaitingFunding`; any
  mismatch → `unverified`. Neither non-verified state binds, and both revoke
  the session's bindings. A wrong network ID or magic is a 412.
  `verifiedAvailable` excludes collateral; `collateralState` is `ready` only
  when every collateral ref is in the snapshot, matched and ADA-only.
- An identical recheck keeps the `bindingId` and extends it; a different
  snapshot gets a new binding and revokes the old one. A quote extends its
  binding to at least the quote's expiry.

## Lifecycle on the wire

`GET /intents/:id` and `GET /tx/:hash` return the v1 `Tx`, with `action`,
`drawId`, `validUntil` and ISO `lastCheckedAt`:

| Internal | `status` | `recovery` |
|---|---|---|
| prepared, awaiting_lace, signed, delivery_unknown | `unknown` | track |
| submitted (after a rollback: `rolledBack`) | `submitted` | track |
| included; confirmed without verified effects | `included` | track |
| confirmed (depth ≥ 3) with verified effects | `confirmed` | complete |
| included_script_failure | `failed` | rebuild at depth ≥ 3, else track |
| rejected_by_ledger, signature_refused | `rejected` | rebuild only once reconciled |
| quote_expired | `expired` | rebuild only once reconciled |
| expired_unseen | `expired` | rebuild |
| competing_spend | `conflict` | rebuild |

"Reconciled" means tip past validUntil on the primary and a second
synchronized source, the original hash unseen, and the inputs resolved. A 404,
a timeout or elapsed time alone always stays `track`. An expired quote that
was never witnessed is looked up by its body hash (the browser records that
hash before sending the witness). `/tx/:hash` for a hash this service never
quoted is a 404. A witness receipt (202) is `submitted` or `unknown`.

## Not implemented here, and why

- **Transaction building and witness verification** (`TxBuilder`) and
  **chain reading** (`ChainReader`): the adapters in `../adapters`.
- **The worker** (merge/begin/progress/settle/sweep/discard, auto-fill, the
  optional service contribution). `POST /jobs` only records one advancing job
  per draw; `drainOutbox` is the restart step a worker would call.
- **Journal compaction, multi-process locking**: one process owns a journal.
  Sessions, bindings and scans are process memory; a restart ends sessions but
  never loses tracked hashes, signed payloads or the outbox.

## Tests

```
cd off-chain && ./node_modules/.bin/vitest run src/steel-draw/service
cd off-chain && ./node_modules/.bin/tsc --noEmit
```

All adapters in the tests are test doubles defined in the test files.
