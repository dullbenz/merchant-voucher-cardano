// Deterministic recovery from a checkpoint written by another worker with
// other step sizes. Real offline proof, real prover split arithmetic; the
// guard is a stand-in predicate (no evaluator, no chain).
import { beforeAll, describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { serializeData } from "@meshsdk/core"
import * as A from "./abi.mjs"
import { prove } from "./steps.mjs"
import { nextStep, greatestFit, maxDigits, OffCanonical, NoFeasibleStep, EvaluationBudget, PROVER } from "./resume.mjs"
import { proverSplit } from "../../exp-steps.mjs"

// A real chiavdf proof needs a Python with chiavdf (SD_PROVER_PYTHON); without one these tests are skipped.
const PY = process.env.SD_PROVER_PYTHON || "python3"
const python = spawnSync(PY, ["-c", "import chiavdf"]).status === 0
const same = (a: any, b: any) => serializeData(A.phase(a)) === serializeData(A.phase(b))

describe("greatestFit", () => {
  it("one probe when the largest fits; otherwise the greatest fitting value within log2 probes", async () => {
    let calls = 0
    expect(await greatestFit(1, 20, async x => (calls++, x <= 20))).toBe(20)
    expect(calls).toBe(1)
    for (const k of [1, 7, 13, 19]) {
      calls = 0
      expect(await greatestFit(1, 20, async x => (calls++, x <= k))).toBe(k)
      expect(calls).toBeLessThanOrEqual(1 + Math.ceil(Math.log2(20)))
    }
    await expect(greatestFit(1, 20, async () => false)).rejects.toThrow(NoFeasibleStep)
  })
})

describe.runIf(python)("resume from the live checkpoint", () => {
  // Computed in beforeAll: vitest runs a skipped suite's body to collect it, and this needs chiavdf.
  let proof: any, split: any
  beforeAll(() => {
    proof = prove("5a".repeat(32), 20_000)
    split = proverSplit(PROVER, proof)
  }, 60_000)

  it("continues an exponent checkpoint another worker left mid-chunk (7 digits, not the greedy chunk)", async () => {
    const theirs = split(proof.chunks[0], [7])[0]
    const live = { ...theirs.out, kind: "exp" } as any
    const livePhase = (await import("./steps.mjs")).expPhase(theirs.out)
    const kmax = maxDigits(proof, livePhase.bit)
    const { candidate, evaluations } = await nextStep(proof, livePhase, async (c: any) => c.n <= 5)
    expect(candidate.n).toBe(5) // the greatest measured safe span
    expect(evaluations).toBeLessThanOrEqual(1 + Math.ceil(Math.log2(kmax)))
    // The step resumes exactly at the live state and lands on the canonical walk.
    const expected = split({ start: theirs.out }, [5])[0]
    expect(same(candidate.next, (await import("./steps.mjs")).expPhase(expected.out))).toBe(true)
    const canonicalAfter = split(proof.chunks[0], [12])[0]
    expect(same(candidate.next, (await import("./steps.mjs")).expPhase(canonicalAfter.out))).toBe(true)
    void live
  }, 120_000)

  it("walks to Done from any checkpoint with any guard, on the canonical states", async () => {
    const { expPhase } = await import("./steps.mjs")
    let ph: any = expPhase(split(proof.chunks[0], [3])[0].out)
    for (let i = 0; i < 300 && ph.kind !== "done"; i++) {
      const { candidate } = await nextStep(proof, ph, async (c: any) => c.n <= 4 + (i % 3))
      ph = candidate.next
    }
    expect(ph).toEqual({ kind: "done" })
  }, 240_000)

  it("stops on a checkpoint that is not the proof's canonical state", async () => {
    const { expPhase } = await import("./steps.mjs")
    const good = expPhase(split(proof.chunks[0], [7])[0].out) as any
    const forged = { ...good, acc: [good.acc[0] + 2n, good.acc[1]] }
    await expect(nextStep(proof, forged, async () => true)).rejects.toThrow(OffCanonical)
  }, 60_000)

  it("resumes a prime checkpoint at any counter and keeps the greatest safe span", async () => {
    const live = { kind: "disc", counter: 5, rounds: 0 }
    const { candidate } = await nextStep(proof, live, async (c: any) => c.hints.length + c.n <= 9)
    expect(candidate.hints.length + candidate.n).toBe(9)
    expect(candidate.next).toEqual({ kind: "disc", counter: 14, rounds: 0 })
    await expect(nextStep(proof, { kind: "disc", counter: 3, rounds: 2 }, async () => true)).rejects.toThrow(OffCanonical)
  }, 60_000)

  it("keeps long runs of cheap hints inside the eight-probe budget", async () => {
    const long = { ...proof, hints: { 1024: Array(400).fill("1") } }
    const live = { kind: "disc", counter: 0, rounds: 0 }
    const { candidate, evaluations } = await nextStep(long, live, async (c: any) => c.hints.length <= 72)
    expect(candidate.hints).toHaveLength(72)
    expect(evaluations).toBeLessThanOrEqual(8)
  })

  it("bounds the high probe across an abrupt transition into costly rounds", async () => {
    const mixed = { ...proof, hints: { 1024: Array(55).fill("1") } }
    const probes: number[] = []
    const { candidate } = await nextStep(mixed, { kind: "disc", counter: 0, rounds: 0 }, async (c: any) => {
      probes.push(c.n)
      return c.n <= 4
    })
    expect(probes[0]).toBe(6)
    expect(candidate.n).toBe(4)
    expect(probes.length).toBeLessThanOrEqual(8)
  })

  it("caps evaluations per step", async () => {
    await expect(nextStep(proof, { kind: "disc", counter: 0, rounds: 0 }, async () => false, { maxEvaluations: 3 })).rejects.toThrow(EvaluationBudget)
  }, 60_000)

  it("shrinks on the typed Mesh budget refusal seen during the Preprod discriminant check", async () => {
    const live = { kind: "disc", counter: 0, rounds: 0 }
    const probes: number[] = []
    const { candidate, evaluations } = await nextStep(proof, live, async (c: any) => {
      const span = c.n + c.hints.length
      probes.push(span)
      if (span > 2) throw Object.assign(Error(
        "spend: the script needs 3515981 memory and 5166160054 steps, more than the 4950000 and 3000000000 its redeemer states"
      ), { code: "EXUNITS_TOO_LOW" })
      return true
    })
    expect(probes[0]).toBeGreaterThan(2)
    expect(candidate.n + candidate.hints.length).toBe(2)
    expect(evaluations).toBeLessThanOrEqual(8)
    await expect(nextStep(proof, live, async () => {
      throw Object.assign(Error("over provisional budget"), { code: "EXUNITS_TOO_LOW" })
    })).rejects.toThrow(NoFeasibleStep)
  })

  it("propagates an explicit evaluation reject instead of shrinking", async () => {
    await expect(nextStep(proof, { kind: "disc", counter: 0, rounds: 0 }, async () => { throw Error("validator failed") })).rejects.toThrow(/validator failed/)
  }, 60_000)
})
