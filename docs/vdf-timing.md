# SealDraw · measuring the work behind a ten-minute seal

**The Mac sustained 200,541 sequential squarings per second for almost ten minutes.** On 13 December 2026 the Apple Silicon Mac completed 120,000,000 squarings in **598.382584 seconds** (9 min 58.38 s). The 200-byte result and proof verified in 4.577 milliseconds. The sustained rate was within 1% of each short run, so the reference implementation maintained its pace across a 29-fold increase from the largest short test.

## Measured performance

We timed complete proof generation with [chiavdf 1.2.4](https://pypi.org/project/chiavdf/1.2.4/) on arm64, using a 1,024-bit class-group discriminant. Each output verified.

| Sequential squarings | Wall time | Squarings per second | Sample |
| ---: | ---: | ---: | --- |
| **120,000,000** | **598.382584 s** | **200,540.5959** | Sustained run |
| 4,194,304 | 20.829 s | 201,371 | Single run |
| 2,097,152 | 10.537 s | 199,025 | Single run |
| 1,048,576 | 5.231 s | 200,453 | Median of three |

[Chia’s specification](https://docs.chia.net/chia-blockchain/consensus/proof-of-time/) describes the group family and discriminant size. SealDraw uses the same family and size with its own transcript and proof witnesses. Computing the output alone may take less time than generating a complete proof. Cardano evaluation, block inclusion and settlement are separate operations. The project prover took about 1.0–1.4 seconds for each of three synthetic 1,024-step fixtures.

### Verify the sustained result

The [benchmark record](../spec/benchmarks/chiavdf-120m.json) contains the public test input, measured times and encoded result and proof. Their combined SHA-256 is `7d3eabff15e0a0f284699504c449109698df53114fac06bcae55348be69cff0e`. With chiavdf 1.2.4 installed, run the following from the repository root. This checks the computation. Reproducing the wall time requires a new timed run.

```python
import hashlib, json, pathlib, chiavdf

run = json.loads(pathlib.Path("spec/benchmarks/chiavdf-120m.json").read_text())
encoded = bytes.fromhex(run["result_and_proof_hex"])
assert len(encoded) == 200
assert hashlib.sha256(encoded).hexdigest() == run["sha256"]
d = chiavdf.create_discriminant(run["input_ascii"].encode("ascii"), 1024)
x = bytes.fromhex("08") + bytes(99)
assert chiavdf.verify_wesolowski(d, x, encoded[:100], encoded[100:], 120_000_000)
assert not chiavdf.verify_wesolowski(d, x, encoded[:100], encoded[100:], 120_000_001)
```

## A conditional ten-minute design

An independent, unpredictable contribution must first become detectable **no earlier than seal opening** and be included in the frozen input. If it first appears exactly at opening, an evaluator has the full 600 seconds before cutoff. A later contribution shortens that head start. The argument also requires the included contribution to survive finality and the input to stay fixed after cutoff.

Participation is optional. Settlement can proceed with zero contributions or with the app offline. The timing argument only applies if someone supplies fresh, independent input that reaches the frozen draw. A contributor who already knows the value can have a longer head start.

[Maleki et al., section VIII-E](https://arxiv.org/html/2611.06268v1#S8.SS5) report a fastest CPU evaluator of about 360,000 squarings per second and model specialized hardware at 3.6 times that rate, drawing on [Zhu et al.’s ASIC design](https://opencryptology.org/2022/755). That gives 1.296 million per second. Doubling the model gives 2.592 million, rounded up to **2.6 million per second**. This calculation uses one sequential chain. The three chains described in [Chia’s Timelord documentation](https://docs.chia.net/chia-blockchain/architecture/timelords/) run independently.

At that doubled rate, 600 seconds covers 1,560,000,000 squarings. An illustrative setting of **1.6 billion** takes **615.38 seconds, about 10 min 15 s**. The model leaves roughly 15 seconds of work at the cutoff if evaluation starts at opening.

| Assumed single-chain rate | Time for 1.6 billion squarings | Basis |
| --- | ---: | --- |
| 200,541/s | 2 h 12 min 58 s | Extrapolated from sustained reference proof generation |
| 1.3 million/s | 20 min 31 s | Rounded specialized hardware model |
| 2.6 million/s | 10 min 15 s | Doubled model rounded up |
| 3 million/s | 8 min 53 s | Sensitivity check, below the ten-minute target |

The threshold for 600 seconds is about 2.667 million squarings per second. A new hardware estimate above 1.333 million per second would use up the doubled-rate margin. Revisit that margin and account separately for network and finality delays before choosing future parameters.

## What the test draws establish

The historical Preprod draw used **1,024 squarings and 19 verification steps**. The local V4 replay has a 30-second contribution window. The separate SealDraw pilot has a 180-second window and 1,024 squarings. The ten-minute design does not change any of those terms.

The [Wesolowski construction](https://ir.cwi.nl/pub/30021/) supports sequential work with efficient verification. A longer draw still needs enough time to confirm the final input, compute the output and witnesses, fit and confirm every proof checkpoint and settle before refunds open. Validate those operations together at the chosen parameters before committing to a settlement deadline.
