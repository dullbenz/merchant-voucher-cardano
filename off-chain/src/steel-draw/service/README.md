# Steel Draw service core (API v1)

The chain-independent part of the Steel Draw pilot HTTP service: request
validation, sessions, idempotency, quotas, quote windows, the transaction
lifecycle, durable state and the `/api/v1` handler. It implements the
"Wire contract v1", "Validity and fees" and the service defaults from
"Operations, acceptance and delivery" in the Steel Draw handoff. Nothing here
has been run against a chain; it is tested offline only.

## Modules

| File | Role |
|---|---|
| `app.ts` | `createApp(deps)`: node:http handler for every v1 route; origin/session/CSRF checks, identity gate, no-store headers, redacted logging |
| `ports.ts` | Injected interfaces: `ChainReader`, `TxBuilder`, `Submitter`, `Clock`, `LogEvent` |
| `schema.ts` | Strict validators for every request body and query (unknown fields rejected, 64 KiB limit) |
| `errors.ts` | Error envelope and code → status mapping (400 … 503, Retry-After) |
| `identity.ts` | Pinned Preprod identity (same values as `../../review.ts`) and slot ↔ time |
| `session.ts` | Anonymous sessions, `__Host-` cookie, CSRF token, wallet bindings (5 min, rotate on reconnect) |
| `idempotency.ts` | (deployment, session, operation, key) + sha256 of canonical JSON; replay or 409 |
| `ratelimit.ts` | Token buckets: 30 reads/min/IP, 5 builds/min/session, 2 live unsigned intents/session |
| `validity.ts` | Quote window `[lower, upperExclusive)` per action and phase; 60 s headroom rule |
| `lifecycle.ts` | Pure intent/tx state machine; rebroadcast and fresh-build rules |
| `store.ts` | Transactional store interface, `MemoryStore`, `FileStore` (fsynced JSON-lines journal) |
| `delivery.ts` | Outbox delivery, observation of the original hash, restart drain |

## What is injected

`createApp({ config, chain, builder, submitter, clock, store, log?, workerStatus? })`.
`config.network` must be `"preprod"` (anything else throws at startup);
`config.origin` must be an exact https origin. The chain reader supplies
identity/tip, the release manifest, UTxO resolution, draws, positions and tx
observations (including a second synchronized source past validity). The
builder builds/evaluates bodies and verifies/assembles witnesses. The
submitter sends signed bytes and reports accepted / rejected / unknown.

## Not implemented here, and why

- **Transaction building and witness verification** (`TxBuilder`): owned by
  the validator/builder lane, which is written in parallel against the
  blueprint. This core must not bind to script hashes or Mesh.
- **Chain reading** (`ChainReader`), including era-history cross-checks and
  the second-source query: needs a provider; this core makes no network calls.
- **The worker** (merge/begin/progress/settle/sweep/discard, auto-fill, the
  optional service contribution): needs keys, proofs and a persistent host.
  `POST /jobs` only records one advancing job per draw; `drainOutbox` is the
  restart step a worker would call.
- **Journal compaction, multi-process locking**: one process owns a journal.
  Sessions and bindings are process memory; a restart ends sessions but never
  loses tracked hashes, signed payloads or the outbox.

## Tests

```
cd off-chain && env -u INDEXER_URL npx vitest run src/steel-draw/service
```

All adapters in the tests are test doubles defined in the test files.
