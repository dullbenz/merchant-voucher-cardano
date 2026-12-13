# SealDraw namespace handoff

The integrated protocol baseline is `066c3e7`. Its ancestors include
`fd0fc65` (browser pin and API), `d626dbb` and `940ec81` (local fixtures),
`7552fb1` (protocol wire integration), and `d30c455` (operator harness).
The protocol branch supplied the source revisions `c404b51`, `6218f3d`
and `0bbfe43` for selective integration and comparison. They are not
parents of the baseline. The [historical setup](seal-draw-preprod-setup.md)
remains retired.

The 48-transaction reviewer is independent. No change to the prover’s
`LOTBILL/v2` derivation or the 14 historical blueprint entries is intended.

The handlers are `seal_draw` and `seal_draw_factory`. All nine protocol tags
use `SEALDRAW/v1/`. Rebuild the blueprint, confirm script hashes and require
a fresh operator seed, Settings, factory, carrier and independently verified
deployment pin. Follow the [operator checklist](seal-draw-preprod-gate.md)
and [wire contract](../spec/seal-draw-api-v1.md). The private deployment
schema is `seal-draw/deployment/v1`. No write action is open by default.

## Offline comparison

This 80 tADA setup is a rejected scenario. It predates the requirement for a separate S3 recipient. Recalculate the reference deposit, fees and change with the final isolated carrier before any proposed funding. It uses synthetic inputs, default
parameters and the earlier execution budgets for estimates only.

| | Lovelace | tADA |
|---|---:|---:|
| Fee S1 (Settings launch) | 310,853 | 0.310853 |
| Fee S2 (factory bootstrap) | 279,810 | 0.279810 |
| Fee S3 (draw reference script) | 839,361 | 0.839361 |
| **Fees, total (spent)** | **1,430,024** | **1.430024** |
| Locked · Settings output | 1,500,000 | 1.5 |
| Locked · factory output | 2,000,000 | 2.0 |
| Locked · draw reference script, held by the bootstrap key | 66,718,800 | 66.7188 |
| **Locked, total** | **70,218,800** | **70.2188** |
| Change · S1 | 3,189,147 | 3.189147 |
| Change · S3 | 5,162,029 | 5.162029 |
| **Change, total (free)** | **8,351,176** | **8.351176** |
| **Funding** | **80,000,000** | **80.0** |
| Collateral at risk only on a script failure (S1 / S2) | 466,280 / 419,715 | 0.46628 / 0.419715 |

The 20 tADA reserve rules this scenario out. The selected operator budget
is 100 tADA, split 95 and 5. The new offline estimate leaves 28.351176 tADA.
The independent worker ceiling is 80 tADA, split 75 and 5. The combined
ceiling is 180 tADA. No funds have been approved. Reconcile fees and actual
amounts within the ceilings and evaluate against confirmed inputs before
signing. Users obtain their own test ADA from the official faucet.

## Independent carrier dry build

With separate synthetic bootstrap, worker and carrier payment keys, the 95 + 5 tADA scenario reproduced the 1.430024 tADA fee estimate and 70.218800 tADA in locked outputs. This left 28.351176 tADA, or 8.351176 above the floor. Estimated sizes including one witness allowance were 3,297 bytes for S1, 2,582 for S2 and 15,543 for S3. The largest leaves 841 bytes under the 16,384-byte limit. Recheck the actual signed sizes, parameters, validity and costs. The dry build proves neither live evaluation nor confirmation.

## Rollback

Disable admissions, stop new work and preserve every signed hash, journal
and manifest. Reconcile uncertain deliveries before retrying. Keep exits
available only when the release identity and chain are trusted. A frontend
rollback uses a compatible, read-only package at the canonical hostname.
Never point a new client or signer to retired state.
