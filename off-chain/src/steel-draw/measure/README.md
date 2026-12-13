# Compare the pilot with a Preprod evaluator

The replay issues disposable keys and uses Scalus. The default test is
offline. The commands below capture only unsigned bodies with script
witnesses, synthetic inputs, Scalus budgets and the size after local signing.
The last command sends these synthetic inputs to public Preprod Koios for
Ogmios phase-two evaluation. It has no submit method. Use a new directory
only for this test. Never supply a participant wallet or a live fixture.

With the pinned tools and off-chain dependencies installed, start at the root.

```sh
just -f on-chain/Justfile build
cd off-chain
out=$(mktemp -d)
STEEL_DRAW_CAPTURE_DIR="$out" ./node_modules/.bin/vitest run src/steel-draw/chain/pilot-bootstrap.test.ts &&
  node --import tsx src/steel-draw/measure/compare-preprod.mjs --evaluate-synthetic "$out"
```

Capture uses current slot times because a fixed fixture date may lie outside
the node's known era horizon. The runner requires two complete job sequences
and checks every redeemer by purpose and index, the sum of declared budgets
in the CBOR and the signed size. It compares local execution to the live
evaluator on the same transaction and hypothetical UTxO set. The isolated
factory and Settings inputs differ from the live deployment. Script-free
orders and carrier publication have no phase-two budgets.

One run on 13 December 2026 at Preprod height 5,524,392 matched 57 redeemers
across 38 transactions. It included four fills, a seal contribution, a
13 test-ADA claim and two separate 5 test-ADA refunds. Starting at Begin,
the settlement replay used 21 progress steps, 23 transactions through Settle
and 25 through Sweep and Claim. These counts exclude setup, orders, fills,
contribution, merge and later reserve recovery. New keys and nonces change
the proof schedule.

| Checkpoint metric | Highest observed | Guard |
| --- | ---: | ---: |
| Measured memory | 4,659,059 | 4,720,000 |
| Measured CPU | 2,818,254,337 | 2,820,000,000 |
| Declared memory | 4,845,422 | 4,950,000 |
| Declared CPU | 2,930,984,511 | 3,000,000,000 |
| Locally signed bytes | 13,572 | 15,400 |

The maximum measured CPU is only 0.062% below the scheduling guard.
The scheduler must re-evaluate each candidate and shrink steps when needed.
This sample gives no universal transaction bound or fairness guarantee.
An evaluation cannot establish phase-one ledger acceptance, actual Lace
signing or Preprod payout. Verify those separately on the confirmed pilot.
