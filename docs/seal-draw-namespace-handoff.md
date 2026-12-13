# SealDraw namespace handoff

The isolated release integrates the protocol wire changes from `c404b51`, the
operator funding harness from `6218f3d`, and the offline comparison in
`0bbfe43`. The [historical setup](seal-draw-preprod-setup.md) remains retired.
The 48-transaction reviewer is independent. No change to the prover’s
`LOTBILL/v2` derivation or the 14 historical blueprint entries is intended.

The handlers are `seal_draw` and `seal_draw_factory`. All nine protocol tags
use `SEALDRAW/v1/`. Rebuild the blueprint, confirm script hashes and require
a fresh operator seed, Settings, factory, carrier and independently verified
deployment pin. Follow the [operator checklist](seal-draw-preprod-gate.md)
and [wire contract](../spec/seal-draw-api-v1.md). The private deployment
schema is `seal-draw/deployment/v1`. No write action is open by default.

## Offline comparison

This 80 tADA setup is a rejected scenario. It uses synthetic inputs, default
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
The independent worker budget is 80 tADA, split 75 and 5. Both require
approval and real evaluation against confirmed inputs. These figures exclude
the separately funded Lace wallets, worker execution and transfer fees.

## Rollback

Disable admissions, stop new work and preserve every signed hash, journal
and manifest. Reconcile uncertain deliveries before retrying. Keep exits
available only when the release identity and chain are trusted. A frontend
rollback uses a compatible, read-only package at the canonical hostname.
Never point a new client or signer to retired state.
