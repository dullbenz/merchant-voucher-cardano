# Historical Steel Draw fixtures (TEST-ONLY)

**Superseded wire shapes.** These samples predate the v1 interface freeze. In particular they use the old version string, wallet balance shape and status vocabulary. Keep them for generator regressions only. Use `spec/steel-draw-api-v1.md`, the shared vectors and the HTTPS integration test for compatibility.

Synthetic, deterministic responses for the Steel Draw wire contract v1
(`/api/v1`), so the web client can be built and tested before the service
exists. **They are not chain evidence.** Every hash, key, address, ref and CBOR
string is a repeated hex pattern (`7e57…`, `b10c…`, `5c41…`, `ee…`). There are
no real keys, people's addresses, provider URLs or credentials. Never serve
these from a production build or expose them as routes on the public surface.

## Layout

- `v1/<group>.<httpStatus>.<state>.json` is one endpoint state. Each file is a
  wrapper: `{testOnly, note, name, method, route, path, status, remark?,
  requestHeaders?, request?, responseHeaders?, body}`. Only `body` is the HTTP
  response body. The original samples use the following fields. success bodies start with
  `apiVersion: "v1"`, `requestId` and, once a deployment is resolved,
  `deploymentId`. Error bodies are exactly
  `{code,message,requestId,retryable,recovery,latestRef?,txHash?}`.
- `v1/state-transitions.json` holds the intent/tx lifecycle, draw phase and
  job phase machines: states, allowed transitions, events and the primary
  action for each state. It also lists the recovery codes.
- `generate.mjs` is the only source. Edit it, then run
  `node src/steel-draw/fixtures/generate.mjs` from `off-chain/`. The test fails
  if `v1/` drifts from the generator's output.
- `index.mjs` provides `loadFixture(name)`, `fixtures` (`[{name, method, route,
  path, status}]`), `fixtureNames()` and the slot/time helper.

## Loading

```js
import { loadFixture, fixtures } from "./index.mjs"; // Node only (reads from disk)
const ctx = loadFixture("context.200.manifest").body;
```

Keep these JSON files outside the web bundle.

Run the test:
`env -u INDEXER_URL npx vitest run src/steel-draw/fixtures/fixtures.test.ts`
(from `off-chain/`; it is offline).

## Assumptions

- **Slot ↔ time.** One helper, `slotToIso` / `isoToSlot` in `index.mjs`, sets
  every date. Preprod system start is 1654041600 (2022-06-01T00:00:00Z). Byron
  covers slots 0–86399 at 20 s each. From slot 86400
  (2022-06-21T00:00:00Z), slots are 1 s, so `slot = posix − 1655683200`. The
  test checks this against `SLOT_CONFIG_NETWORK.preprod` from the pinned Mesh
  2.0.1. The service must still use the node's era history.
- **Sample world.** Everything happens on 13 Dec 2026 UTC. Draw `dr_test_7c2b`
  goes through the success path: lower bound 12:59:47Z, C 13:15:00Z,
  M 13:18:00Z, R 15:15:00Z. `dr_test_613f` times out, `dr_test_0e00` has no
  sales and `dr_test_a51e` is completed. C is the create lower bound plus 900
  slots, rounded up to a whole minute.
- **Transaction topology is illustrative.** The inputs, outputs, asset names
  and which UTxO holds the proceeds are placeholders. They are not the
  validator design. Lovelace balances, fees no higher than 2 tADA and windows
  of 60–180 slots are internally consistent.
- **Shapes beyond the contract table.** These are fixture choices and should
  be reviewed: nested objects such as `terms`, `verification`,
  `admissibleActions`, `walletNet`, `verifiedAvailable`, input/output entries
  and list cards; enum values such as `phase`, `networkState`,
  `collateralState`, `status` and `recovery`; and the `{slot, at}` time points.
