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
| Tickets per draw | `max_issued = 8` | Creator's choice in `[1, 2^24]`; default `2^24` (no creator cap) |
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

## Gates

Validator (`aiken check`): the `v2_*` tests in `lib/seal_draw/v2.test.ak` and
every pilot test unchanged; V1 blueprint hashes byte-identical to the pinned
manifest. Devnet (isolated ports, distinct disposable keys): >8 creations,
≥9 issued tickets, real winner payout, timeout refund, replay and concurrency
rejections, measured fees, sizes and budgets, preserved V1 actions.
