# Steel Draw: modeling the ten-minute seal window

This is a design note, not a production fairness claim. The deployed reviewer records a closed Preprod fixture. The local V4 seal demo uses a 30-second seal and **1,024** sequential squarings, not the parameters below. It tests transcript binding, verification and payout with test ADA. No mainnet or real-money launch is implied.

## What is optional

Anyone can contribute. The app attempts one fresh contribution within each eligible seal window, but app identity, app availability and a minimum contribution count are not consensus requirements. Without an independent unpredictable included contribution, settlement can still proceed, but the timing argument below does not apply. A contribution from a party that already knows or controls its value is not fresh entropy for that party.

## What we measured, and what the papers report

The Chia reference uses repeated squaring with a 1,024-bit class-group discriminant; Steel Draw uses the same group family and size, with different transcript and proof-witness derivation. The CPU run below times the reference's complete proof generation, not just the earliest moment the result is available and not the deployed project prover. It establishes a baseline rather than a lower bound for an adversary.

| Chia reference 1.2.4 on the project Mac (arm64) | Wall time | Effective iterations/second |
| --- | ---: | ---: |
| 1,048,576 steps (median of three earlier samples) | 5.231 s | 200,453 |
| 2,097,152 (one further sample) | 10.537 s | 199,025 |
| 4,194,304 (one further sample) | 20.829 s | 201,371 |

Every output in these runs verified. The larger samples were not used to time a Cardano transaction. Separately the shipped project prover needed roughly 1.0–1.4 seconds for three synthetic 1,024-step fixtures, including its proof/witness work.

- [Chia's VDF specification](https://docs.chia.net/chia-blockchain/consensus/proof-of-time/) describes the matched 1,024-bit computational family. [Chia's ASIC documentation](https://docs.chia.net/chia-blockchain/architecture/timelords/) reports rates around a million steps/sec for its Timelord cluster. The chains run separately; do not add their speeds to treat them as a single faster chain.
- [Maleki et al. (2026), §VIII-E](https://arxiv.org/html/2611.06268v1#S8.SS5) reports a public x86 sample median of 174,000 steps/sec and a fastest known software evaluator of approximately 360,000 steps/sec in its sources. It models specialized hardware at 3.6 times that rate, or 1.296 million/sec, using [Zhu et al.'s synthesized 28 nm ASIC design](https://opencryptology.org/2022/755). This multiplication is a model, not an observed ASIC throughput or a ceiling. Rates for other VDF groups and discriminant sizes are not interchangeable.
- [Wesolowski's paper](https://ir.cwi.nl/pub/30021/) supplies the sequential-work and efficient-verification construction. It is not a theorem about the fastest available hardware or about when a lottery transcript becomes knowable.

## Test the worst window, not the convenient midpoint

Assume a fresh contribution is first visible to an adversary at the opening of a ten-minute seal and is included in the frozen input. Earlier visibility, loss of the contribution before the chain is finalized, or an eligible change after cutoff would alter the bound. With that assumption, the visibility-to-cutoff head start is at most 600 seconds.

Double the modeled 1.296 million/sec to 2.592 million/sec, rounded upward to 2.6 million/sec. To exceed 600 seconds at that rate, the draw needs **more than 1,560,000,000** sequential steps. **1.6 billion** is an illustrative round setting:

| Evaluator | Time at 1.6 billion steps | What kind of number |
| --- | ---: | --- |
| Mac at roughly 201,000/sec | roughly 2 h 12 min | Extrapolation from the reference proof-generation run |
| Rounded modeled specialized evaluator, 1.3 million/sec | 20 min 31 s | Hardware model, not a measured end-to-end time |
| Doubled model, 2.6 million/sec | 10 min 15 s | Stress assumption |
| An evaluator at 3 million/sec | 8 min 53 s | Sensitivity example; fails a ten-minute target |

This is not a claim about all existing or future computers. Review credible single-chain results before setting parameters for future draws. At 1.6 billion, a new reference above roughly **1.33 million/sec** would erode the 2× modeling margin for 600 seconds. Existing draws must retain their declared terms. A production choice also needs a separate finality/safety allowance; 1.6 billion at the rounded stress rate has only about 15 seconds beyond the illustrative cutoff.

The honest settlement deadline must cover the actual time to obtain network confirmation, compute the VDF and generate its project-specific witnesses, fit and confirm all verification checkpoints, and settle before refunds open. The local short deadline cannot be reused just because the verifier accepted a 1,024-step fixture. First validate updated-root acceptance and old-root proof rejection on a private chain, including a contribution at the earliest eligible boundary. Then benchmark a matched higher-iteration prover and node settlement path before making a stronger timing claim.
