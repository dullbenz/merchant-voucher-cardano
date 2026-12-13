# SealDraw pilot protocol (v1, TEST-ADA, Preprod only)

The pilot has separate browser-to-Scalus tests and a signed, local Yaci replay.
These tests make no claim of a deployed pilot, genuine Lace signature or live
Preprod settlement. See [local checks](../seal-draw-web/README.md) and the
[Preprod acceptance checklist](../docs/seal-draw-preprod-gate.md).
Every figure below is labeled with its evidence class (see `spec/randomness.md`
§3.6): *validator test* (Aiken `aiken check` on the real handlers), *offline
build* (MeshJS 2.0.1 builds an unsigned transaction locally; nothing is
evaluated by a node), *estimate*.

The HTTP contract is `spec/seal-draw-api-v1.md` (owned by the frontend lane).
This document is the chain side it refers to.

## 1. Scope and constraints

- The application is Preprod-only. The service verifies the chain independently.
  Script parameter 1 binds the transcript domain. It cannot attest which ledger
  is running the script. The isolated test runner requires a loopback Yaci
  node with magic 42, uses the same script domain, and creates no live release.
- No oracle. Randomness is the class-group Wesolowski VDF over the draw's
  frozen transcript, verified on chain in checkpoints (as in `spec/settle.md`).
  The freshness gate (Gate 2) has **not** passed: SealDraw makes no fairness
  claim beyond "the winner is a deterministic function of the frozen
  transcript, checked on chain".
- No service key. The service builds unsigned transactions; buyers, creators
  and holders sign in their own wallets. Fill, contribute, merge, verification,
  settle, sweep, discard and close are permissionless. Nothing requires the
  service to contribute.
- Historical validators are untouched: all 11 LotBill blueprint entries keep
  their hashes (checked against the main tree's blueprint).

## 2. Scripts (blueprint ABI)

| Blueprint title | Parameter | Purpose |
|---|---|---|
| `seal_draw_factory.seal_draw_factory` (mint, spend) | `boot: OutputReference` | One-shot factory token; counts admissions |
| `seal_draw.seal_draw` (mint, spend) | `config: Config { factory, settings_policy, settings_name, magic }` | Draw policy and address: pot, node, orders, verification states, receipts |

Compiled sizes (blueprint, unapplied): draw 15,163 B, factory 1,928 B.
Applied with sample parameters (`measure/carrier.mjs`): draw **15,242 B**, factory **1,972 B**.
The `SEALDRAW/v1/` domain is one byte shorter than the earlier pilot's domain
in each of the 9 constants; the earlier figures were 15,251 B and 1,976 B
(see `docs/seal-draw-preprod-setup.md` for that deployment).

### 2.1 Initialization order (no hash cycle)

1. Pick a bootstrap UTxO `b`. Apply `seal_draw_factory(b)` → factory hash `F`.
2. Apply `seal_draw(Config{F, settings policy, settings name, 1})` → draw policy `P`.
3. One bootstrap transaction spends `b` and mints the factory token
   `"SEALDRAW/v1/factory"` into a single output at `F`'s address holding ADA
   and the token only, with inline datum
   `FactoryState{draw_policy: P, preset: 1, remaining: 8, admissions_end: lower bound + 7 days}`.
4. A reference-script carrier holds the applied draw script.

Nothing needs a key after step 3. A wrong `draw_policy` in the datum only
blocks creation (Create checks `state.draw_policy == P`). Off-chain,
`chain/apply.mjs` performs steps 1–2 with the pinned Aiken CLI and refuses
magic ≠ 1; script code is given to Mesh with its CBOR wrapping, and the
derived addresses are checked against the blueprint hashes.

### 2.2 Factory

- Mint (bootstrap): `boot` spent; mint exactly one factory token; one output at
  the factory address with ADA + token, no reference script, the datum above.
- Spend (admit): exactly one factory input; `remaining > 0`; the transaction
  ends before `admissions_end`; the draw policy mints **exactly** one 24-byte
  pot token and its node token (`draw_id ‖ 0x0001`), quantity 1 each; one
  continuing output with the same address and value and `remaining − 1`.
  (Before commit `cc8700b` any draw-policy mint satisfied admission, so a Fill
  or a burn could have consumed admissions; three regression tests now cover it.)

## 3. Preset 1 (fixed in the script)

| Term | Value |
|---|---|
| Ticket price | 5 tADA |
| Receipt ADA (to the holder with the receipt) | 3 tADA |
| Seed (creator's prize contribution) | 3 tADA |
| Pot deposit | 8 tADA |
| Node deposit | 3 tADA |
| Verification deposit (per instance, returned to its starter) | 12 tADA |
| VDF iterations T | 1024 |
| Tickets | at most 8, one per receipt |
| Close C | Create's validity lower bound + 15 min |
| Seal end M | C + 3 min |
| Refund from R | C + 120 min |
| Admissions | 8 draws, within 7 days of bootstrap |

Creator locks 14 tADA (pot 8 + seed 3 + node 3); an order holds exactly 8 tADA;
the prize is `seed + sold × price` (3 to 43 tADA).

## 4. State, datums and token names

| Role | Token name | Datum |
|---|---|---|
| Pot | `draw_id` (24 B) | `Pot{terms, status: Open \| Settled{winner,total,root,y} \| Claimed{holder,total}, node_live}` |
| Node | `draw_id ‖ be2(1)` (26 B) | `Node{terms, sold, refunded, acc, contributions, frozen: Option<digest>}` |
| Verification | `blake2b_224("SEALDRAW/v1/verify" ‖ P ‖ draw_id ‖ anchor)` (28 B) | `Verify{terms, root, total, y, proof, disc, ell, phase, anchor, starter}` |
| Receipt | `draw_id ‖ be2(1) ‖ be3(index) ‖ be3(1)` (32 B) | none (held in the buyer's wallet) |
| Order | none | `Order{draw_id, owner, holder}` |

`draw_id = blake2b_256("SEALDRAW/v1/draw" ‖ seed tx id ‖ be4(ix))[0..24]`.
Receipt indexes are **0-based in fill order** (the first fill is index 0).

### 4.1 Transcript and winner (domain `SEALDRAW/v1/…`)

```
acc0   = H("SEALDRAW/v1/node0" ‖ be4(magic) ‖ P ‖ draw_id)
fill   : acc' = H("SEALDRAW/v1/fill" ‖ acc ‖ receipt name ‖ order tx id ‖ be4(order ix))
seal   : acc' = H("SEALDRAW/v1/seal" ‖ acc ‖ nonce32)          (optional contributions)
digest = H("SEALDRAW/v1/node" ‖ acc ‖ be4(sold) ‖ be4(contributions))   (Merge freezes it)
root   = H("SEALDRAW/v1/transcript" ‖ be4(magic) ‖ P ‖ draw_id ‖ digest ‖ be4(sold))
winner = int(H("SEALDRAW/v1/winner" ‖ root ‖ ser(y))) mod sold
```

`H` is blake2b-256. The VDF prover keeps the LOTBILL/v2 derivation domains for
the discriminant, challenge and Miller–Rabin bases (`off-chain/vdf/prove_settle.py`),
applied to `root`. Cross-language vectors: `chain/vectors.mjs` writes
`on-chain/lib/seal_draw/abi.test.ak`, in which Aiken reproduces 10 JS hashes
and decodes 9 MeshJS-encoded datums and redeemers into the on-chain types.

## 5. Actions

Outputs are checked by index; the wallet's change comes after them (checked in
an offline Mesh build of Create and Fill).

| Action | Who signs | Window | Effect |
|---|---|---|---|
| Create | creator | ends before C; factory admits | mint pot + node; pot 11 tADA, node 3 tADA |
| Order | buyer (no script) | — | 8 tADA at the draw address with `Order` |
| Fill | nobody required | ends before C; sold < 8; node not frozen | order → node +5 tADA, receipt + 3 tADA to holder |
| Cancel | order owner | any time | whole order value to owner, even a malformed order |
| Contribute | nobody required | [C, M) | `acc ← seal(acc, nonce)`; optional |
| Merge | nobody required | ≥ M | freeze `digest` |
| Begin | anchor key input (starter) | [M, R); sold > 0 | mint verification token, 12 tADA deposit |
| Progress | nobody required | [M, R) | one checkpoint of the verifier |
| Settle | nobody required | [M, R); phase Done | pot → Settled(winner…); deposit to starter |
| Discard | nobody required | ≥ R, or pot no longer Open | burn verification token; deposit to starter |
| Sweep | nobody required | after Settle | node proceeds into the pot; node deposit to creator |
| Claim | current holder of the winning receipt | after Sweep | prize to the receipt's address; pot → Claimed |
| BurnLosing | receipt holder | after Claim | burn a losing receipt |
| Refund | receipt holder | ≥ R while pot Open | 5 tADA to the holder |
| Close | nobody required | ≥ R, all refunded | node deposit to creator |
| Reclaim | creator | node gone; Open or Claimed | pot deposit (+ seed if unsettled) to creator |

Settlement (`< R`) and refunds (`≥ R`, pot Open) never overlap. A draw with no
sales cannot be verified; it closes at R.

## 6. Measurements

### 6.1 Sizes (offline build; `off-chain/src/seal-draw/measure/carrier.mjs`)

| Transaction | Bytes (one vkey witness) | Limit |
|---|---|---|
| Reference-script carrier of the applied draw script | 15,543 | 16,384 |
| Create (factory inline, draw by reference, Settings read) | 3,631 | 16,384 |
| Fill | 1,151 | 16,384 |

### 6.2 Handler budgets (validator test, one handler, Aiken estimate)

| Handler (test) | Memory | CPU |
|---|---|---|
| factory bootstrap | 192,119 | 69,850,812 |
| Create (draw mint) | 745,370 | 292,596,736 |
| Create (factory admit) | 459,437 | 172,642,084 |
| Fill (mint) | 758,207 | 304,972,017 |
| Fill (each delegated spend) | 312,927 | 125,705,810 |
| Cancel | 260,391 | 95,613,938 |
| Contribute | 476,361 | 184,539,122 |
| Merge | 427,770 | 170,934,995 |
| Begin | 921,509 | 370,899,205 |
| Settle | 1,237,629 | 505,755,739 |
| Discard | 565,961 | 217,369,402 |
| Sweep | 876,604 | 372,946,600 |
| Claim | 671,102 | 303,806,582 |
| BurnLosing | 485,555 | 181,616,539 |
| Refund | 849,169 | 336,599,806 |
| Close | 775,511 | 300,233,719 |
| Reclaim | 411,436 | 146,050,900 |

A full transaction adds one delegated spend per script input (Fill: mint + two
spends ≈ 1.38 M memory, an estimate), well under the per-transaction limits
recorded in `spec/settle.md` (Preprod 17.5 M memory; project ceiling 4.95 M,
replay guard 4.72 M memory and 2.82 B CPU).

### 6.3 Verification checkpoints (validator test, real offline proof)

`measure/steps-aiken.mjs` turns one real proof (root `5a…5a`) into
`on-chain/lib/seal_draw/steps.test.ak`: 26 checkpoints (9 discriminant, 5
challenge, 12 exponent), each run through the SealDraw Progress handler, plus
a twin test that builds the same fixture without the handler. **All 26
checkpoints pass**, ending in Done. Net budget = checkpoint − twin:

| Checkpoints | Net memory | Net CPU | Against the 4.72 M / 2.82 B guard |
|---|---|---|---|
| Discriminant (9) | 0.67–2.77 M | 0.80–2.80 B | within |
| Challenge (5) | 0.71–2.20 M | 0.33–0.90 B | within |
| Exponent (12 prover chunks) | 4.47–5.32 M | 1.14–1.35 B | **11 of 12 above the memory guard** |

Under the `SEALDRAW/v1/` namespace every checkpoint and its twin measure
exactly 6 memory units and 1,038 CPU steps less than under the legacy
namespace, so every net figure above is unchanged.

Control: the same 12 exponent chunks, run through the LotBill demo's own
Progress handler (`lotbill3/demo.check_step`) in the same harness, measure
4.46–5.31 M net, yet that code peaked at 4.69 M on devnet. The harness
overstates both alike, and SealDraw costs exactly **7,453 memory units more
than the demo per chunk** (0.14 %; the CPU difference is similarly small). The
expected on-node peak is therefore about 4.70 M, *estimate*, inside the 4.72 M
guard with roughly 20 K headroom. That headroom is thin: a different root can
produce a heavier chunk. The worker resumes from the actual checkpoint and
tries a smaller checked split, with up to eight probes. An unfit step stops
the worker. For prime checkpoints, bound the projected cost of the entire
first probe at 5.47 billion CPU and 128 positions, including any transition
from cheap hints to expensive rounds. The estimate only chooses the search
range. The measured guard is unchanged. An evaluation error stops the worker.

Progress declares measured execution units plus 4% rounded up. At the
measured limit the declared maximum is 4,908,800 memory and 2,932,800,000
steps. Other pilot builder actions retain 10%. Check the aggregate declared
units before returning any rebuilt transaction and again after serialization.
A value above 4,950,000 memory or 3,000,000,000 CPU blocks the build. The
node replay also measures the final signed bytes with Ogmios and checks
inclusion, fees and output effects at depth three or greater.

## 7. Off-chain components

| Path | Role |
|---|---|
| `off-chain/src/seal-draw/chain/abi.mjs` | hashes, names, Plutus data |
| `chain/apply.mjs` | parameter application, Preprod-only |
| `chain/plans.mjs` | one pure plan per action |
| `chain/decode.mjs` | chain UTxOs → plan inputs |
| `chain/mesh.mjs` | plan → MeshJS parts, Preprod slots |
| `chain/steps.mjs` | offline prover and checkpoint schedule |
| `service/**` | API v1 core with injected chain/builder/submitter |
| `fixtures/**` | historical generator regressions only |
| `chain/resume.mjs` | bounded checkpoint search and canonical exponent splits |
| `preprod/setup.mjs` | unsigned operator setup dry run only |
| `preprod/canary.mjs` and `runtime.mjs` | operator-only loopback HTTPS, real provider, final evaluation and explicitly enabled Lace witness delivery |
| `preprod/worker-canary.mjs` | separate worker signer, one approved draw and job scope, fixed collateral, bounded fees and durable hash tracking |
| `chain/manifest.mjs` | loads a manifest; refuses the template, other networks and incomplete records |
| `off-chain/deployments/seal-draw-preprod.template.json` | deployment manifest shape; **not deployed** |

## 8. Known limits

- Gate 2 (freshness) is not passed. The last filler or contributor before M can
  grind the transcript; the VDF delay (T = 1024) is far below the time they
  have. This is a pilot of the mechanics, not a fair lottery.
- One node, 8 tickets, one preset; no split.
- Receipts and orders must be held at supported key addresses.
- If verification is not finished by R, the draw refunds; a starter's deposit
  returns through Discard.

## 9. Preprod setup boundary

Use the [operator checklist](../docs/seal-draw-preprod-gate.md). The unsigned
setup requires `--funding-tx`, with two fresh ADA-only outputs for the dedicated
operator. The larger output seeds the factory. The smaller output seeds new
Settings. No index is inferred from the retired deployment. Keep worker
funds separate and release signing and verification under operator control.
The offline estimate uses synthetic inputs, default parameters and earlier
measured budgets. Only evaluation of the actual transaction measures its
execution units. No manifest is approved by an estimate.
