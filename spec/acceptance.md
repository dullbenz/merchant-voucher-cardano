# Acceptance: test manifest and criteria (Phase A)

The machine-readable manifest is [`vectors/test-manifest.json`](vectors/test-manifest.json);
the names below must match it exactly (the off-chain checker compares both).
A test is acceptance evidence only for what it really exercises: the compiled
validator on a real node for devnet claims, the real validator entry points for
validator claims. Anything run on a test instance, an emulator or a mock is
labeled so and is not cited for the property it replaces. Negative tests assert
defensive invariants; none constructs an exploit. Evidence classes are defined
in [`randomness.md`](randomness.md#evidence-classes).

## Rules for the checker

- Every acceptance run uses `set -o pipefail` before piping to `tee`.
- `just test` requires the devnet: a missing Yaci DevKit is a failure, not a pass.
- The checker reads `aiken check`'s JSON report and vitest's JSON report and fails
  if a **mandatory** test is missing, skipped, todo or failed, if the devnet phase
  ran zero end-to-end tests, or if the names here and in the JSON manifest differ.
- A **feature-bound** test may be absent only when its feature's code is absent
  and the feature is listed under [Cut features](#cut-features), changed in the
  same commit as the code removal.
- Devnet end-to-end tests do not run in the devnet-less unit pass, so they never
  appear there as skipped.

## Validator tests (Aiken) — mandatory

How they run: each test builds a whole transaction (fixtures in
`on-chain/lib/lotbill/fixtures.ak`) and runs, through the real validator entry
points in `on-chain/validators/lottery.ak`, every execution of this script the
ledger would run for it: the mint handler if the policy mints or burns, and the
spend handler for each spent input at the script address, each with its
redeemer (a missing or undecodable redeemer rejects). Scripts of other
policies are assumed to approve, so every rejection is this script's own. A
sweep requires its base transaction to pass and every mutation to be rejected.
Coverage of the rules themselves is checked by a mutation run that disables
one condition at a time and requires some test to fail (results recorded in
the validator commit's message).

| Family | Tests |
|---|---|
| Voluntary seal contributions (local devnet) | `contribution_chains_and_freezes`, `contribution_window`, `contribution_preserves_root`, `contribution_requires_token`, `contribution_excludes_mint` |
| Known-answer encodings (vectors from [`vectors/hashes.json`](vectors/hashes.json)) | `vector_draw_id`, `vector_acc0`, `vector_receipt_name`, `vector_fill_acc`, `vector_transcript_root` |
| Create: identities and bounded terms | `create_ok`, `create_ok_zero_seed`, `create_rejects_wrong_draw_id`, `create_rejects_seed_not_spent`, `create_rejects_mint_sweep`, `create_rejects_script_input`, `create_rejects_settings_paused`, `create_rejects_settings_missing`, `create_rejects_terms_sweep`, `create_rejects_sale_too_short`, `create_rejects_sale_too_long`, `create_rejects_output_sweep`, `create_rejects_output_aliasing` |
| Fill coupling and retry | `fill_ok`, `fill_retry_ok_other_shard_state`, `fill_retry_ok_other_shard`, `fill_rejects_terms_mismatch_sweep`, `fill_rejects_order_funding_sweep`, `fill_rejects_order_fields_sweep`, `fill_rejects_shard_overflow`, `fill_rejects_receipt_output_sweep`, `fill_rejects_shard_output_sweep`, `fill_rejects_mint_sweep`, `fill_rejects_input_set_sweep`, `fill_rejects_output_aliasing` |
| Role mix-ups across actions; state is never an order | `role_pot_rejects_other_actions`, `role_shard_rejects_other_actions`, `role_order_rejects_other_actions`, `role_order_datum_with_lottery_token_has_no_role`, `role_tokenless_lookalike_has_no_role` |
| Redeemer agreement and delegation | `redeemer_mixed_actions_rejected`, `redeemer_argument_mismatch_rejected`, `spend_delegation_requires_mint`, `handler_rejects_wrong_action_kind` |
| Mint bound to its transition | `mint_without_transition_sweep` |
| Output aliasing | `payout_index_sweep`, `combined_output_satisfies_neither` (plus the aliasing cases inside `create_rejects_output_aliasing` and `fill_rejects_output_aliasing`) |
| Nothing else runs | `other_script_input_rejected`, `other_purposes_rejected_sweep` |
| Cancel, including malformed-but-decodable orders | `cancel_ok`, `cancel_ok_after_refund_window`, `cancel_ok_unfillable_orders_sweep`, `cancel_rejects_sweep` |
| Refund | `refund_ok`, `refund_rejects_before_tr`, `refund_rejects_receipt_sweep`, `refund_rejects_payout_sweep`, `refund_rejects_successor_sweep`, `refund_rejects_exhausted_shard` |
| Reclaim and close | `reclaim_ok_sweep`, `reclaim_rejects_sweep`, `close_shard_ok`, `close_shard_rejects_sweep` |
| Time, with the real 604,800,000 ms, at millisecond and slot granularity | `time_fill_close_minus_1ms_ok`, `time_fill_at_close_rejected`, `time_refund_tr_minus_1ms_rejected`, `time_refund_at_tr_ok`, `time_slot_boundaries`, `time_bound_inclusivity_sweep`, `time_missing_bounds_rejected_sweep` |
| Conservation (deterministic pseudo-random sweep: seeded fill and refund sequences, each step through the real handlers, ±1 lovelace successors rejected; no fuzz library) | `prop_conservation_fill_refund` |

What the sweeps cover:

- `create_rejects_mint_sweep`: extra token, missing shard token, quantity 2, foreign policy minted.
- `create_rejects_terms_sweep`: `k` = 1 and 3; price below the hard minimum, above the maximum, below Settings' minimum; negative seed; deposits below floor; unaligned close; pointer and script creator addresses.
- `create_rejects_output_sweep`: wrong pot value; pot with a stake credential; pot created sealed; shard with `sold ≠ 0`, wrong `acc0`, wrong index, wrong value; a reference script on an output.
- `create_rejects_output_aliasing`: `pot_ix` equal to a shard index; duplicate shard indexes; index out of range.
- `fill_rejects_terms_mismatch_sweep`: each of the eight `DrawTerms` fields changed in the order.
- `fill_rejects_order_funding_sweep`: under- and over-funded by 1 lovelace; a foreign asset in the order.
- `fill_rejects_order_fields_sweep`: quantity 0, negative and above the maximum; negative fee; receipt lovelace below floor; unsupported recipient.
- `fill_rejects_receipt_output_sweep`: wrong recipient; receipt ADA short and over by 1; a datum on the receipt output; wrong token name.
- `fill_rejects_shard_output_sweep`: shard under- and overpaid by 1; wrong `acc`; wrong `sold`; `refunded`, terms or address changed.
- `fill_rejects_mint_sweep`: two receipts; no receipt; wrong name; a foreign mint.
- `fill_rejects_input_set_sweep`: no order; a third script input; `order_ref = shard_ref`; references swapped; a pot or shard named as the order.
- `role_pot_rejects_other_actions`, `role_shard_rejects_other_actions`, `role_order_rejects_other_actions`: every (role, action) pair outside the table in [`lottery.md`](lottery.md#binding-rules).
- `mint_without_transition_sweep`: each minting action without its required spends, and with its spends under another action.
- `payout_index_sweep`: payout index out of range; pointing at a same-address output of another value.
- `other_purposes_rejected_sweep`: withdrawal, certificate, vote, proposal present.
- `cancel_ok_unfillable_orders_sweep`: quantity 0, terms of no shard, under- and over-funded, holding a foreign asset — each returns its exact value.
- `cancel_rejects_sweep`: no owner signature; payout to another address with the owner's signature; payout short by 1; two orders; a mint present.
- `refund_rejects_receipt_sweep`: receipt of the other shard or another draw; two receipts; no burn; wrong name length.
- `refund_rejects_payout_sweep`: payout to an address other than the holder's; short and over by 1; holder not signing; `receipt_ref` without the token; `receipt_ref` at a script address.
- `reclaim_ok_sweep`: seed 0 and seed > 0, sealed and unsealed pot.
- `reclaim_rejects_sweep` / `close_shard_rejects_sweep`: before `T_r`; no creator signature; wrong amount or address; no burn; (close) receipts outstanding.
- `time_slot_boundaries`: fill with exclusive upper bound at slot `C` passes and at `C + 1` fails; refund with lower bound at `slot(T_r) − 1` fails and at `slot(T_r)` passes.

### Steel Draw pilot

The pilot uses separate factory and draw handlers. The ABI vectors check
encoding and the paired checkpoint tests measure script and wrapper costs.
These checks are mandatory alongside the historical validator tests.

| Family | Tests |
|---|---|
| Pilot abi | `abi_hashes_match_js`, `abi_datums_match_js` |
| Pilot factory | `factory_bootstrap_ok`, `factory_bootstrap_without_its_input`, `factory_bootstrap_two_tokens`, `factory_bootstrap_capacity_nine`, `factory_bootstrap_longer_admissions`, `factory_bootstrap_token_elsewhere`, `factory_bootstrap_extra_asset` |
| Pilot factory | `factory_not_spent_by_a_fill`, `factory_not_spent_by_a_burn`, `factory_not_spent_with_two_draws` |
| Pilot create | `steel_draw_create_ok`, `create_factory_admits`, `create_factory_last_admission`, `create_factory_exhausted`, `create_factory_not_decremented`, `create_factory_counter_reset`, `create_factory_after_admissions_end` |
| Pilot create | `create_factory_without_draw_mint`, `create_factory_value_drained`, `create_paused`, `create_without_settings`, `create_factory_for_another_policy`, `create_counterfeit_factory`, `create_not_signed` |
| Pilot create | `create_seed_not_the_creators`, `create_draw_id_of_another_seed`, `create_close_sixteen_minutes`, `create_other_price`, `create_capacity_nine`, `create_extra_mint`, `create_pot_short` |
| Pilot create | `create_valid_past_close`, `create_spends_a_draw_input` |
| Pilot fill | `fill_first_ticket`, `fill_eighth_ticket`, `fill_ninth_ticket`, `fill_order_spend_delegates`, `fill_valid_at_close`, `fill_underfunded_order`, `fill_overfunded_order` |
| Pilot fill | `fill_order_of_another_draw`, `fill_receipt_to_another_holder`, `fill_receipt_ada_short`, `fill_wrong_accumulator`, `fill_frozen_node`, `fill_two_receipts`, `fill_order_with_a_token` |
| Pilot cancel | `steel_draw_cancel_ok`, `cancel_after_close_and_any_draw_state`, `cancel_malformed_value_still_returns`, `cancel_unsigned`, `cancel_to_holder`, `cancel_short`, `cancel_never_spends_a_node` |
| Pilot contribute | `contribute_at_close`, `contribute_second`, `contribute_zero_sales`, `contribute_before_close`, `contribute_valid_past_seal_end`, `contribute_short_nonce`, `contribute_count_unchanged` |
| Pilot contribute | `contribute_after_freeze`, `contribute_with_a_mint` |
| Pilot merge | `merge_at_seal_end`, `merge_before_seal_end`, `merge_twice` |
| Pilot begin | `steel_draw_begin_ok`, `begin_before_seal_end`, `begin_valid_past_refund_at`, `steel_draw_begin_wrong_root`, `begin_root_of_another_magic`, `begin_unfrozen_node`, `begin_zero_sales` |
| Pilot settle | `steel_draw_settle_ok`, `settle_not_done`, `settle_other_winner`, `settle_deposit_to_another`, `settle_valid_past_refund_at` |
| Pilot sweep | `sweep_ok_even_after_refund_at`, `steel_draw_sweep_open_pot`, `sweep_proceeds_short` |
| Pilot claim | `claim_by_current_holder`, `claim_losing_receipt`, `steel_draw_claim_before_sweep`, `claim_not_signed`, `claim_prize_short` |
| Pilot refund | `refund_at_deadline`, `refund_unfrozen_node`, `steel_draw_refund_one_ms_early`, `refund_after_settlement`, `refund_receipt_not_issued`, `refund_paid_short` |
| Pilot close | `close_all_refunded`, `close_zero_sales`, `steel_draw_close_with_tickets_outstanding`, `close_before_refund_at` |
| Pilot reclaim | `reclaim_after_close`, `reclaim_after_claim`, `reclaim_unclaimed_prize`, `reclaim_node_still_live`, `reclaim_not_signed` |
| Pilot discard | `discard_after_refund_at`, `discard_obsolete_after_settlement`, `discard_while_still_open` |
| Pilot burn | `burn_losing_after_claim`, `burn_losing_before_claim` |
| Pilot names | `names_are_distinct_lengths` |
| Pilot checkpoint disc | `checkpoint_00_disc`, `overhead_00_disc`, `checkpoint_01_disc`, `overhead_01_disc`, `checkpoint_02_disc`, `overhead_02_disc`, `checkpoint_03_disc` |
| Pilot checkpoint disc | `overhead_03_disc`, `checkpoint_04_disc`, `overhead_04_disc`, `checkpoint_05_disc`, `overhead_05_disc`, `checkpoint_06_disc`, `overhead_06_disc` |
| Pilot checkpoint disc | `checkpoint_07_disc`, `overhead_07_disc`, `checkpoint_08_disc`, `overhead_08_disc` |
| Pilot checkpoint ell | `checkpoint_09_ell`, `overhead_09_ell`, `checkpoint_10_ell`, `overhead_10_ell`, `checkpoint_11_ell`, `overhead_11_ell`, `checkpoint_12_ell` |
| Pilot checkpoint ell | `overhead_12_ell`, `checkpoint_13_ell`, `overhead_13_ell` |
| Pilot checkpoint exp | `checkpoint_14_exp`, `overhead_14_exp`, `checkpoint_15_exp`, `overhead_15_exp`, `checkpoint_16_exp`, `overhead_16_exp`, `checkpoint_17_exp` |
| Pilot checkpoint exp | `overhead_17_exp`, `checkpoint_18_exp`, `overhead_18_exp`, `checkpoint_19_exp`, `overhead_19_exp`, `checkpoint_20_exp`, `overhead_20_exp` |
| Pilot checkpoint exp | `checkpoint_21_exp`, `overhead_21_exp`, `checkpoint_22_exp`, `overhead_22_exp`, `checkpoint_23_exp`, `overhead_23_exp`, `checkpoint_24_exp` |
| Pilot checkpoint exp | `overhead_24_exp`, `checkpoint_25_exp`, `overhead_25_exp` |

## Validator tests (Aiken) — feature `seal`

`seal_ok`, `seal_ok_any_input_order`, `seal_rejects_before_close`,
`seal_rejects_shard_sweep` (missing, duplicated, other draw, tokenless, spent
instead of referenced), `seal_rejects_already_sealed`,
`seal_rejects_pot_output_sweep` (value, root, total or address changed),
`exits_ok_sealed_and_unsealed`.

## Validator tests (Aiken) — feature certified class-group operations

These unit tests exercise the Piece A arithmetic and checkpoint helpers.
The settlement transaction and winner payout have separate gates.

`square_correct`, `square_altered_witness`, `square_altered_result`, `square_noncanonical`, `square_encoded_352`, `compose_correct`, `compose_altered_witness`, `compose_altered_result`, `compose_noncanonical`, `compose_encoded_352`, `inverse_nontrivial_scale`, `unfinished_state_cannot_finish`, `empty_chunk_cannot_advance`.

## Validator tests (Aiken) — feature settle replay (TEST-ONLY, devnet-only)

Handler tests of the lotbill_settle validator (on-chain/lib/lotbill2/settle.test.ak):
Verify-token binding, Begin, Settle and starter repayment, Discard, Sweep of the
full node set, the claim of seed plus proceeds, the unclaimable-by-creator prize,
and the refund/settle time boundary. Proof arithmetic is covered by the
certified class-group tests and the devnet replay (E13–E20).

`verify_name_is_28_bytes_and_distinct_from_other_roles`, `verify_name_depends_on_anchor_draw_and_policy`, `begin_ok`, `begin_anchor_in_datum_differs`, `begin_starter_differs_from_anchor_owner`, `begin_anchor_not_spent`, `begin_name_of_another_anchor`, `begin_two_tokens`, `begin_script_anchor`, `begin_wrong_total`, `begin_wrong_root`, `begin_not_at_start_phase`, `begin_after_deadline`, `settle_ok`, `settle_last_millisecond_ok`, `settle_at_refund_deadline`, `settle_deposit_to_operator`, `settle_deposit_short`, `settle_unfinished_verification`, `settle_twice`, `settle_wrong_winner`, `settle_verify_token_of_other_anchor`, `settle_transcript_mismatch`, `discard_after_deadline_without_pot`, `discard_one_ms_before_deadline_without_pot`, `discard_after_settle_with_pot`, `discard_while_open`, `discard_with_counterfeit_pot`, `discard_to_operator`, `discard_short`, `discard_without_burn`, `sweep_ok`, `sweep_missing_node`, `sweep_repeated_node`, `sweep_creator_takes_one_lovelace_of_proceeds`, `sweep_proceeds_to_other`, `sweep_twice`, `sweep_open_pot`, `sweep_without_burn`, `claim_ok_pays_seed_plus_proceeds`, `claim_before_sweep`, `claim_losing_ticket`, `claim_short`, `claim_twice`, `claim_unsigned`, `reclaim_unclaimed_prize_refused`, `reclaim_unclaimed_prize_refused_even_with_full_value`, `reclaim_after_claim_returns_deposit_only`, `reclaim_after_claim_overpaid`, `reclaim_open_after_all_closed`, `reclaim_open_with_node_outstanding`, `refund_open_at_deadline_ok`, `refund_one_ms_early`, `refund_settled_draw`, `close_root_after_full_refund_ok`, `close_with_tickets_outstanding`, `close_on_settled_pot`, `spend_delegate_requires_own_mint`, `spend_delegate_with_own_mint`, `settle_wrong_winning_position`, `claim_needs_no_burned_node`, `claim_receipt_of_other_draw`.

## Validator tests (Aiken) — feature closed demo (TEST-ADA only)

Handler tests of the lotbill_demo validator and the demo_gate policy
(on-chain/lib/lotbill3/demo.test.ak): the settle suite adapted to the demo
identity, then creation through the one-shot gate and authentic typed
Settings, tickets funded only from a designated buyer's own key inputs,
reserves for at most one split, designated claimants, recovery of stray
owner-tagged funds and exits that never read Settings.

`demo_verify_name_is_28_bytes_and_distinct_from_other_roles`, `demo_verify_name_depends_on_anchor_draw_and_policy`, `demo_begin_ok`, `demo_begin_anchor_in_datum_differs`, `demo_begin_starter_differs_from_anchor_owner`, `demo_begin_anchor_not_spent`, `demo_begin_name_of_another_anchor`, `demo_begin_two_tokens`, `demo_begin_script_anchor`, `demo_begin_wrong_total`, `demo_begin_wrong_root`, `demo_begin_not_at_start_phase`, `demo_begin_after_deadline`, `demo_settle_ok`, `demo_settle_last_millisecond_ok`, `demo_settle_at_refund_deadline`, `demo_settle_deposit_to_operator`, `demo_settle_deposit_short`, `demo_settle_unfinished_verification`, `demo_settle_twice`, `demo_settle_wrong_winner`, `demo_settle_verify_token_of_other_anchor`, `demo_settle_transcript_mismatch`, `demo_discard_after_deadline_without_pot`, `demo_discard_one_ms_before_deadline_without_pot`, `demo_discard_after_settle_with_pot`, `demo_discard_while_open`, `demo_discard_with_counterfeit_pot`, `demo_discard_to_operator`, `demo_discard_short`, `demo_discard_without_burn`, `demo_sweep_ok`, `demo_sweep_missing_node`, `demo_sweep_repeated_node`, `demo_sweep_creator_takes_one_lovelace_of_proceeds`, `demo_sweep_proceeds_to_other`, `demo_sweep_twice`, `demo_sweep_open_pot`, `demo_sweep_without_burn`, `demo_claim_ok_pays_seed_plus_proceeds`, `demo_claim_before_sweep`, `demo_claim_losing_ticket`, `demo_claim_short`, `demo_claim_twice`, `demo_claim_unsigned`, `demo_reclaim_unclaimed_prize_refused`, `demo_reclaim_unclaimed_prize_refused_even_with_full_value`, `demo_reclaim_after_claim_returns_deposit_only`, `demo_reclaim_after_claim_overpaid`, `demo_reclaim_open_after_all_closed`, `demo_reclaim_open_with_node_outstanding`, `demo_refund_open_at_deadline_ok`, `demo_refund_one_ms_early`, `demo_refund_settled_draw`, `demo_close_root_after_full_refund_ok`, `demo_close_with_tickets_outstanding`, `demo_close_on_settled_pot`, `demo_spend_delegate_requires_own_mint`, `demo_spend_delegate_with_own_mint`, `demo_settle_wrong_winning_position`, `demo_claim_needs_no_burned_node`, `demo_claim_receipt_of_other_draw`, `demo_reserve_unsplit_root_covers_one_split_only`, `demo_create_ok`, `demo_create_and_gate_accept_the_same_transaction`, `demo_create_without_gate_mint`, `demo_create_gate_token_of_other_seed`, `demo_create_with_two_gate_tokens`, `demo_create_root_with_depth9_reserve`, `demo_create_sale_longer_than_parameter`, `demo_create_delay_not_a_parameter`, `demo_create_unsigned`, `demo_gate_unknown_seed`, `demo_gate_seed_not_spent`, `demo_gate_unsigned`, `demo_gate_settings_paused`, `demo_gate_without_settings`, `demo_gate_settings_nft_away_from_settings_script`, `demo_gate_counterfeit_settings_policy`, `demo_gate_untyped_settings_datum`, `demo_gate_price_below_settings_minimum`, `demo_gate_other_buyer_set`, `demo_gate_other_creator`, `demo_gate_delay_of_other_fixture`, `demo_gate_two_tokens`, `demo_gate_pot_not_at_output_zero`, `demo_buy_one_ok`, `demo_buy_two_splits_root_ok_and_conserves`, `demo_buy_with_outsider_input`, `demo_buy_spending_a_preexisting_order_utxo`, `demo_buy_holder_not_a_buyer`, `demo_buy_unsigned`, `demo_buy_signed_but_funded_by_other_key`, `demo_buy_funding_ref_not_spent`, `demo_buy_funding_ref_is_the_node`, `demo_buy_funding_ref_control_ok`, `demo_buy_receipt_to_other`, `demo_buy_node_short_one_lovelace`, `demo_buy_at_close`, `demo_buy_three_tickets`, `demo_claim_by_holder_outside_buyer_set`, `demo_claim_needs_no_settings_reference`, `demo_refund_ok_while_settings_paused`, `demo_cancel_stray_funds_back_to_owner`, `demo_cancel_stray_funds_to_someone_else`, `demo_cancel_stray_unsigned`, `demo_cancel_cannot_take_a_protocol_token`

## Devnet end-to-end (vitest on Yaci's cardano-node, inside `just test`)

Two instances of the same compiled validator: the canonical one (7-day refund
delay) and a test instance with a 120-second delay, labeled in test names, logs
and the README. E9–E11 show the exit paths on a real node; they do not show the
seven-day constant.

How they run (`off-chain/src/escrow.e2e.test.ts`): every transaction is built
by the off-chain builders (`off-chain/src/escrow.ts`), signed by throwaway
devnet wallets funded from Yaci's faucet, and submitted to the devnet's
cardano-node. A transaction a test expects to be rejected is built without
local evaluation and with fixed execution units, so the node, not the local
evaluator, rejects it; the test records the node's reason and checks that the
transaction never appears on chain. Amounts are checked on the outputs the
indexer reports, to the lovelace. Each test uses its own wallets (E1 also its
own Settings instance, so pausing it affects no other test), so the tests run
concurrently; E12 runs after them and reads the transactions they recorded.

| Test | Instance | Status |
|---|---|---|
| `E1 settings: pause blocks new draws and nothing else` | canonical | mandatory |
| `E2 order: bulk order becomes one receipt with a contiguous range` | canonical | mandatory |
| `E3 contention: losing fill is rejected and refilled without the buyer signing` | canonical | mandatory |
| `E4 contention: two chained fills on one shard both confirm` | canonical | feature `chained-fills` |
| `E5 race: fill and cancel of one order, exactly one confirms` | canonical | mandatory |
| `E6 stale: fill past its validity is rejected; pending fill becomes confirmed` | canonical | mandatory |
| `E7 close: fill bounded past close is rejected; unfilled order is cancelled in full after close` | canonical | mandatory |
| `E8 window: refund and reclaim before T_r are rejected` | canonical | mandatory |
| `E9 refund (120 s test instance): refunds, reclaim and close return exact amounts` | test | mandatory |
| `E10 empty (120 s test instance): no tickets, seed and deposits return; one wallet in every role; cheapest single ticket` | test | mandatory |
| `E11 seal (120 s test instance): root matches off-chain; exits work sealed and unsealed; seal unavailable once a shard is closed` | test | feature `seal` |
| `E12 budget: every action within the ceiling, full transaction, all redeemers summed` | both | mandatory |
| `E13 settle (TEST-ONLY 900 s devnet instance): reference script deploys within the transaction size limit` | settle (test-only) | mandatory |
| `E14 settle (TEST-ONLY 900 s devnet instance): winner is paid seed plus exact ticket proceeds, once` | settle (test-only) | mandatory |
| `E15 settle (TEST-ONLY 900 s devnet instance): invalid proofs and transitions are rejected` | settle (test-only) | mandatory |
| `E16 settle (TEST-ONLY 900 s devnet instance): no second settlement or new verification after settling` | settle (test-only) | mandatory |
| `E17 settle (TEST-ONLY 900 s devnet instance): verify deposits return to their starters, never the operator` | settle (test-only) | mandatory |
| `E18 settle (TEST-ONLY 900 s devnet instance): sweep returns only creator reserves and moves exact proceeds into the prize` | settle (test-only) | mandatory |
| `E19 settle (TEST-ONLY 900 s devnet instance): timeout draw refunds the full ticket price after its deadline` | settle (test-only) | mandatory |
| `E20 settle (TEST-ONLY 900 s devnet instance): every transaction within the project ceilings` | settle (test-only) | mandatory |
| `E21 demo (TEST-ONLY closed fixture, devnet parameters): applied reference script deploys with at least 128 bytes to spare` | demo (test-only) | mandatory |
| `E22 demo (TEST-ONLY closed fixture, devnet parameters): creation needs the one-shot gate and authentic unpaused Settings` | demo (test-only) | mandatory |
| `E23 demo (TEST-ONLY closed fixture, devnet parameters): tickets are funded only by a designated buyer's own key inputs` | demo (test-only) | mandatory |
| `E24 demo (TEST-ONLY closed fixture, devnet parameters): a Settings pause blocks creation but not refund, close or reclaim` | demo (test-only) | mandatory |
| `E25 demo (TEST-ONLY closed fixture, devnet parameters): the winner, a designated buyer, is paid seed plus exact proceeds once` | demo (test-only) | mandatory |
| `E26 demo (TEST-ONLY closed fixture, devnet parameters): proof, settlement and cleanup run from keys outside the buyer set; deposits return to starters` | demo (test-only) | mandatory |
| `E27 demo (TEST-ONLY closed fixture, devnet parameters): reserves for one split; sweep returns them to the creator and moves exact proceeds` | demo (test-only) | mandatory |
| `E28 demo (TEST-ONLY closed fixture, devnet parameters): every transaction within the project ceilings` | demo (test-only) | mandatory |
| `E29 demo (TEST-ONLY closed fixture, devnet parameters): one funder transfer at the Preprod amounts funds the whole run; provider and node evaluations agree` | demo (test-only) | mandatory |
| `E30 demo resume (TEST-ONLY closed fixture, devnet parameters): the run stops right after A's buy, at the supported stop point` | demo resume (test-only) | mandatory |
| `E31 demo resume (TEST-ONLY closed fixture, devnet parameters): read-only preflight after the sale closed reconstructs the state and evaluates the next steps` | demo resume (test-only) | mandatory |
| `E32 demo resume (TEST-ONLY closed fixture, devnet parameters): tampered or mismatched evidence is refused before any transaction` | demo resume (test-only) | mandatory |
| `E33 demo resume (TEST-ONLY closed fixture, devnet parameters): the resumed run completes on the same identity with no new distribution, Settings, seeds or reference` | demo resume (test-only) | mandatory |
| `E34 demo resume (TEST-ONLY closed fixture, devnet parameters): time-barred refund-fixture checks are recorded as not run; the buyer gate is checked on the settle fixture's open sale` | demo resume (test-only) | mandatory |
| `E35 demo resume (TEST-ONLY closed fixture, devnet parameters): a duplicate resume of the same stopped run is refused and submits nothing` | demo resume (test-only) | mandatory |
| `E36 demo resume (TEST-ONLY closed fixture, devnet parameters): every resumed transaction within the project ceilings` | demo resume (test-only) | mandatory |
| `E37 seal poller (local test ADA): contributes once across restarts, binds the draw and preserves payout and refund` | seal replay (test-only) | mandatory |
| `E38 seal (local test ADA): the updated frozen transcript verifies and settles on chain` | seal replay (test-only) | mandatory |
| `E39 seal (local test ADA): a proof computed for the pre-app transcript is rejected at Begin` | seal replay (test-only) | mandatory |
| `E40 Steel Draw pilot (local test ADA): signed factory through payout, all checkpoints within budget` | Steel Draw pilot replay (test-only) | mandatory |

Budget ceiling for E12: per action, at most 30 % of the per-transaction limits
(3.0 B steps, 4.95 M memory), summed over every redeemer of the transaction (for
Fill: two spends and the mint), and at most 8,192 bytes of serialized
transaction. Each run writes them to `off-chain/build/budgets.json`; the
figures of a recorded run are kept in `vectors/budgets.json`. Aiken's per-test
figures are recorded as estimates only.

## Reports and the checker

`just test` runs the on-chain tests (aiken check's JSON report goes to
`on-chain/build/check.json`), the off-chain unit pass (the devnet tests are left
out of it, so they never appear as skipped), the devnet phase (the devnet
component starts Yaci DevKit and runs every off-chain test against it, with
vitest's JSON report in `off-chain/build/vitest-devnet.json`), and then
`just check-manifest`, which applies the rules above to both reports. At the
project root the devnet is required (`CARDANO_INIT_REQUIRE_DEVNET` defaults to
1 there); the devnet component run on its own still skips without Yaci.

## The seven-day interval

- Validator tests use the real constant at millisecond and slot granularity.
- Optional spike S3 (45 minutes): Yaci's Yano emulator with the clock advanced by
  604,800 slots; if it works, `just -f devnet/Justfile test-refund-window`
  (outside `just test`, evidence class emulator-observed).
- Otherwise the real interval is crossed only in validator tests, and E8–E9 are
  the node evidence. Nothing says seven days were waited.

## Cut features

None. (A feature is cut only by listing it here and in `cut_features` of the
JSON manifest, in the same commit that removes its code.)

## Acceptance criteria (Phase A)

| # | Criterion | How it is shown |
|---|---|---|
| A1 | First commit is `622db167…`, unchanged; no rewritten history; `research.txt` in no commit; nothing pushed | `git log`, `git log --all --name-only`, `git remote` |
| A2 | `just build` passes on a clean clone with the pinned tools | Exit code |
| A3 | `just test` passes with `pipefail`; the devnet ran; every mandatory test passed; none skipped | Log, JSON reports, checker |
| A4 | Every validator family above has passing and failing tests | `aiken check` JSON against the manifest |
| A5 | Exact conservation in E2–E11: balances before and after match to the lovelace | Devnet-observed |
| A6 | Refund boundary at the real constant | Validator tests; emulator-observed if S3 passes; otherwise stated as not crossed on a node |
| A7 | Refill without the buyer signing | E3 |
| A8 | The platform cannot affect existing draws | E1 |
| A9 | Each action within the ceiling, full transaction, all redeemers summed | E12, `vectors/budgets.json` |
| A10 | Minimum ADA measured for every output including the full order datum; cheapest single ticket works; builder and validator agree on funding | `vectors/min-ada.json`, unit tests, E10 |
| A11 | No settle path exists; the refund-only notice precedes every create and order signature; nothing claims a complete lottery or fairness | Blueprint redeemer schema; server test; text scan |
| A12 | Provider compatibility and chain identity checked, with no credential in any log or file | Check output; secret scan |
| A13 | The frontend starts with one command from a clean clone against devnet; the key never reaches the browser | Clean-clone run, asset scan |
| A14 | No secrets, no unrelated changes, no text aimed at reviewers; library pins identical to the scaffold | Scans; diff against `622db167…` |
| A15 | Randomness gate results recorded with evidence classes | [`randomness.md`](randomness.md) |
