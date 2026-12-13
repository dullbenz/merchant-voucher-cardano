# Randomness: no-oracle feasibility

> Status: research only. The escrow script in [`lottery.md`](lottery.md)
> implements **no randomness**: it has no settle path and selects and pays no
> winner. A separate, test-only settlement is specified in
> [`settle.md`](settle.md). Nothing here is described as fair.

## Position

No oracle is a hard constraint. The no-oracle candidate is a class-group
Wesolowski verifiable delay function (VDF) evaluated over the draw's sealed
transcript root `R` (see [`lottery.md`](lottery.md#canonical-transcript)). It is
measured against two gates. Passing both would justify only a new settlement
plan and a new deployment; it changes nothing in the current script.

Excluded, not deferred: drand or any other beacon (an oracle), RSA groups (a
modulus nobody can factor is a trusted setup), and any off-chain or simulated
winner selection.

## Gate 1: verification fits in one transaction

What a verifier would check, per draw. Details marked † follow Chia's
`chiavdf` and are confirmed against the pinned source by the spike.

| Item | Definition |
|---|---|
| Transcript root `R` | Binds network, policy, draw, version, both shard indexes, counts and accumulators; nothing optional, nothing supplied by a settler |
| Group | Class group of discriminant `D = −p`, `p` a 1024-bit prime derived deterministically from `R`†; primality checked on chain or by certificate |
| Input, output | `x` = the group's fixed generator form†; `y = x^(2^T)`, `T` fixed in the draw terms |
| Challenge | `ℓ` = the first prime in a hash sequence over `x ‖ y` (264 bits†); the counter is a checked hint, primality checked on chain |
| Proof | One form `π`; accept iff `π^ℓ · x^(2^T mod ℓ) = y` (Wesolowski, Sect. 4) |
| Mapping | `int(blake2b_256("LOTBILL/v1/winner" ‖ R ‖ bytes(y))) mod N`, walked over shards in index order |
| Reuse | `D` derives from `R`, so a proof is valid for one transcript of one draw on one network |
| Timeout | Only in `[close, T_r)`; afterwards only refunds |

### Spike V1 (bounded: 75 minutes)

1. Known-answer vectors from **chiavdf 1.2.4** (PyPI): two fixed seeds, 1024-bit
   discriminants, `T` = 1,024 and 65,536.
2. Cross-check with an independent short Python implementation of form
   composition and reduction (Cohen, Algorithms 5.4.7 and 5.4.2).
3. Aiken `reduce`, `compose`, `square` on real intermediate forms; `aiken check`
   execution units per operation.
4. Totals: measured unit costs × operation counts, plus both primality checks;
   hint bytes if the prover supplies GCD/reduction hints.
5. Rejection vectors: altered `y`, altered `π`, wrong `T`, wrong `D`, composite
   `ℓ`, non-reduced form, proof for another seed.

| Result | Ceiling | Gate 1 |
|---|---|---|
| One transaction | ≤ 6.0 B CPU steps, ≤ 9.9 M memory, ≤ 8,192 bytes of proof and hints (60 %, 60 %, 50 % of the limits) | passes |
| Several transactions | Number and intermediate state recorded | fails for this slice |
| Neither | — | fails |

Limits used: 10,000,000,000 steps and 16,500,000 memory units per transaction
(the stricter Mainnet/devnet value; Preprod allows 17,500,000), 16,384 bytes
per transaction.

Prior estimate (evidence class **Estimate**, not a measurement): an unhinted
composition needs an extended GCD on 512-bit operands, about 300 division
steps at about 1.3 M steps each from the cost model, so 0.4–0.8 B steps; a
verification needs about 460 of them, 18–37 times the limit. With
prover-supplied hints the step count may fit, but about 59 KB of hints would not
fit a 16 KB transaction.

### Results (spike V1, 2026-12-12)

**Gate 1 fails.** Data: [`vectors/vdf-spike.json`](vectors/vdf-spike.json). The
spike's code (a Python verifier and an Aiken measurement project) was run in an
isolated tools directory and is not part of this repository.

Known-answer (chiavdf 1.2.4, 1024-bit discriminants, seeds
`lotbill-spike-seed-1` and `-2`, `T` = 1,024 and 65,536): all four proofs pass
chiavdf's verifier. An independent Python implementation (Shanks composition,
Cohen 5.4.7; reduction, Cohen 5.4.2) reproduced chiavdf's discriminants, all
four outputs `y = x^(2^T)`, all four 264-bit challenges `ℓ`, and accepted all
four proofs. Altered `y`, altered `π`, wrong `T`, wrong `D` and another seed's
proof were rejected by both; a composite `ℓ` and a non-reduced `y` were rejected
by the Python verifier.

Aiken-measured (`aiken check`, Aiken 1.1.24, real forms on a chiavdf
discriminant, each test asserting the exact expected output):

| Operation | CPU steps | Memory units |
|---|---:|---:|
| Composition with reduction | 765,250,935 | 2,321,991 |
| Squaring with reduction | 780,841,098 | 2,399,565 |
| 512-bit extended GCD | 415,326,329 | 1,352,364 |
| Miller–Rabin round, 264-bit (`expModInteger`) | 18,924,841 | 10,447 |
| Miller–Rabin round, 1024-bit | 278,299,940 | 3,219 |
| **Full verification, seed 1, `T` = 1,024 (`ℓ` supplied)** | **597,490,913,815** | **1,816,535,184** |
| Same with altered `y` (rejected, as expected) | 597,487,921,625 | 1,816,521,593 |

One verification costs about 60 times the CPU limit and 110 times the memory
limit of a transaction, before deriving `ℓ` on chain. Cost depends on the
264-bit `ℓ`, not on `T`: for the research formula's `T = 4.68 × 10⁹` the
estimate is about 612 B CPU and 1,873 M memory (Estimate). A chained split
would hold about 4 group operations per transaction under the memory ceiling,
so about 200 transactions per verification (Estimate; not built). Hints cannot
bring it into one transaction: one reduced form is about 128 bytes, and a
verification needs about 789 operations (Estimate).

Not verified: on-chain derivation of `ℓ` (BQFC serialization, the hash-to-prime
loop); optimised composition (NUCOMP/NUDUPL), which would cost less than the
textbook version measured but was not measured; compiled script and
transaction size; Aiken rejection cases other than altered `y`.

**Gate 2: not passed** (see below). With Gate 1 failed as well, the escrow
slice ships with no settlement, as specified.

## Gate 2: freshness

A VDF output is a function of the transcript alone. A draw would be
unpredictable only if nobody can both choose the final transcript and finish
evaluating before it is frozen for everyone else. In a permissionless
transcript the last writer chooses the final entry and can try candidates
privately, as long as nobody else writes for longer than their evaluation time.
A seal window, contributor rewards and `A = min(L, 30 min)` help only if an
honest entry arrives in that last stretch, which this project does not assume.

The paper gives no more. It proves sequentiality and soundness in the
random-oracle model (Thm 1, Sect. 5.2; Thm 2, Sect. 6.2), takes the input as
sampled with min-entropy at least `k` after the adversary's precomputation
(Def. 3, Remark 2), and says "Precise timing is unlikely to be achievable
without resorting to trusted hardware" (Sect. 1.1). That the delay must exceed
the time an input can be fixed is this project's inference, not a claim of the
paper.

Gate 2 passes only on a written argument that the project's reviewers accept.
No measurement can supply it. Status: **not passed**.

## Outcomes

| Gates | Consequence |
|---|---|
| Either fails | Results recorded here with evidence classes; the escrow slice is unchanged |
| Both pass | Results recorded; settlement would still be a new plan, script and deployment |

In every case the README, CLI and UI say: *"This deployment only refunds. It
selects and pays no winner. Randomness is not implemented."*

## Evidence classes

Every number and claim in the spec, README and evidence carries one class:

| Class | Meaning |
|---|---|
| Estimate | Arithmetic from the pinned cost model, or an Aiken unit-test figure; not a transaction |
| Known-answer | Executed against vectors from an independent, pinned reference |
| Validator test | `aiken check` on the real validator entry points with a constructed transaction |
| Devnet-observed | Accepted or rejected by cardano-node 11.0.1 inside Yaci DevKit 0.12.0 |
| Emulator-observed | Yaci's Yano emulator with an advanced clock; not cardano-node |
| Preprod-observed | Transaction hash and explorer link |

## Pinned references

- Tools: Aiken 1.1.24 (stdlib v4.0.0, Plutus V3), contracts-library-aiken v0.1.0,
  `@contracts-library/meshjs` 0.2.0, `@meshsdk/core` 2.0.1, Yaci DevKit 0.12.0
  (cardano-node 11.0.1, Ogmios 7.0.0, Yaci Store 2.0.7, Yano 0.1.0-pre17),
  just 1.59.0, chiavdf 1.2.4.
- Network parameters: Preprod `epoch_params` epoch 331 read from Koios (a
  third-party indexer) on 2026-12-12: protocol version 11.0, 16,384 bytes,
  10,000,000,000 steps and 17,500,000 memory per transaction, 4,310 lovelace per
  UTxO byte.
- B. Wesolowski, "Efficient verifiable delay functions", J. Cryptology 33:2113–2147
  (2020), https://ir.cwi.nl/pub/30021/Wesolowski2020_Article_EfficientVerifiableDelayFuncti.pdf
  (eprint 2018/623 refused automated download; section numbers are the journal's).
- Plutus cost model and builtin availability: IntersectMBO/plutus
  `plutus-core/cost-model/data/builtinCostModelE.json`,
  `plutus-ledger-api/src/PlutusLedgerApi/Common/Versions.hs`; script context:
  `PlutusLedgerApi/V3/Contexts.hs`; validity bounds: IntersectMBO/cardano-ledger
  `eras/conway/impl/src/Cardano/Ledger/Conway/TxInfo.hs`. Read on `master` on
  2026-12-12; `master` at 08:36 UTC that day was plutus
  `18907f856bbbd698c4ff273f5d6ee74e9aa4883f` and cardano-ledger
  `75b521af870b8e1636e62f1d4ee9651128180795` (the reads happened earlier that
  day, so these name the nearest recorded state, not a pinned release).
- chiavdf: https://pypi.org/project/chiavdf/1.2.4/, https://github.com/Chia-Network/chiavdf
