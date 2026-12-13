# SealDraw Preprod pilot setup: evidence (TEST ADA only)

This page records what the SealDraw pilot setup put on Preprod, and how to
check it again without a key or a signature. All values were read back from
Preprod with a provider whose identity matched the pinned values (network
magic 1, system start 1654041600, block 5,500,000
`6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8`, protocol 11,
16,384-byte transactions, 4,310 lovelace per byte).

Evidence class: **Preprod-observed**, read back on 2026-12-13 at tip height
5,524,491. Every setup transaction was at least 105 blocks deep, with a valid
contract and outputs equal to the signed bodies.

## What this evidence does not show

- **No draw yet.** No token has been minted under the draw policy, and the
  factory still holds all 8 admissions. Nothing here shows a sale, fill,
  verification, settlement, claim or refund under this deployment.
- **The historical draw evidence is a different deployment.** The closed
  Preprod demonstration in the [README](../README.md#closed-preprod-demonstration-test-ada-only)
  and [`evidence.md`](evidence.md) used other scripts and other keys. It is not
  evidence for this pilot, and this pilot is not evidence for it.
- **The browser and Lace workflow is not verified.** No Lace wallet has signed
  a SealDraw transaction, and no browser flow has run against this deployment.
  The setup transactions were signed with a disposable command-line key.
- **No fairness claim.** The freshness gate in
  [`spec/seal-draw-pilot.md`](../spec/seal-draw-pilot.md) has not passed.

## Funding

| | |
|---|---|
| Transaction | `bd6edea3069c09ead87742cbf0aa47033cb3a43fae05d65c02d2e82361c35970` (height 5,524,334) |
| Paid by | the earlier disposable Preprod funder. Its fee, 0.177425 tADA, is not a setup cost. |
| Bootstrap role | output #0, 95 tADA, the factory seed (spent by S2); output #1, 5 tADA, the Settings seed (spent by S1) |
| Worker role | output #2, 75 tADA; output #3, 5 tADA. Both are still unspent: setup did not touch the worker. |

## Setup transactions

| Step | Transaction | Height | Slot | Fee (tADA) | Script budget (memory / CPU steps) |
|---|---|---|---|---|---|
| S1 Settings launch | `f97815b14ef709a332dc35ade6280491d197bc9d9dff84cf7c9c61b5a7893238` | 5,524,371 | 141,483,118 | 0.310853 | 122,737 / 44,845,068 |
| S2 factory bootstrap | `097744dd30f31845ef9fc49c53eff4ea6e01565803035cd8cef9882001870745` | 5,524,375 | 141,483,201 | 0.280074 | 124,841 / 48,946,997 |
| S3 draw reference script | `ab0e40e858ea80d233308c63e9b819d1408dfe2f8a0bca3a715fa7cf0ded6a2a` | 5,524,378 | 141,483,248 | 0.839757 | none (no script runs) |

S1 and S2 each ran one minting script and put collateral at risk (0.46628 and
0.420111 tADA). Neither collateral was consumed.

## Where the bootstrap's 100 tADA went

| | tADA | Kind |
|---|---|---|
| Network fees (S1 + S2 + S3) | **1.430684** | spent |
| Settings output `f97815b1…3238#0`: Settings token, policy `80123b9a562b73e8e2fde727620b662f9aa77db77d306f190f4e7a39` | 1.5 | locked at the Settings script |
| Factory output `097744dd…0745#0`: factory token | 2.0 | locked at the factory script |
| Draw reference-script output `ab0e40e8…6a2a#0`, held by the bootstrap key | 66.75759 | locked while the pilot runs (recoverable afterwards) |
| Change `f97815b1…3238#1` and `ab0e40e8…6a2a#1` | 28.311726 | free |
| **Total** | **100.0** | |

Of the 70.25759 tADA in outputs, none is a fee. The bootstrap key must not
spend the Settings, factory or reference-script output while the pilot runs.

## Deployed values

| | |
|---|---|
| Settings | policy `80123b9a562b73e8e2fde727620b662f9aa77db77d306f190f4e7a39`, name `settings`, address `addr_test1wzqpywu62c4h868zlhnjwcstvche4fmaka7nqmcepa885wgw5cvru`. Value: new draws not paused, minimum ticket price 2 tADA. Only the bootstrap key may change it, with no delay. This is a new instance; the historical demonstration's Settings were not touched. |
| Factory | hash `09a9cd0da1771e374b90e42a649ed3cc6bb51a47e7c2300cc978a1aa`, address `addr_test1wqy6nngd59m3ud6tjrjz5ey760xxhdg6glnuyvqve9u2r2s6m2ckk`. Datum: draw policy below, preset 1, 8 admissions left, admissions end 1797770477000 (2026-12-20 12:41:17 UTC). |
| Draw policy | `212dd67b71d986c0e1e009aedb8317040d8b93cf78b69988783e74ae`, address `addr_test1wqsjm4nmw8vcds8puqy6akurzuzqmzuneautdxvg0ql8ftsg4fhgd`, reference script at `ab0e40e858ea80d233308c63e9b819d1408dfe2f8a0bca3a715fa7cf0ded6a2a#0` |
| Manifest | id `steel-draw-preprod-09a9cd0da1771e37` (an internal identifier fixed by the published digest), digest `395fa06633172c5860b350668bf0fc6280aa961970e9d5bcf5c0bd4da8425d8a` |

The factory hash, the draw policy and both script addresses were derived again
from this tree's blueprint, with the deployed parameters, and match.

## Checking it again

Anyone with a Preprod provider can look up the hashes above. With the setup
artifacts and an owner-only provider file, the harness checks the identity,
each transaction's bytes and its readback. It is read-only and cannot submit:

```
cd off-chain
node src/steel-draw/preprod/verify.mjs --env-file <provider.env> --keys <keys dir> --dir <setup artifacts dir>
```

Exit 0 means all three steps are confirmed. The setup runbook and its recovery
rules are in section 9 of [`spec/seal-draw-pilot.md`](../spec/seal-draw-pilot.md).
The reviewer's address is published with the release, not here.
