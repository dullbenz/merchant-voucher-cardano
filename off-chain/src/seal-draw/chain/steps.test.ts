import { beforeAll, describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { serializeData } from "@meshsdk/core"
import * as A from "./abi.mjs"
import { prove, schedule, STEP_CEILING, beginFields } from "./steps.mjs"

// A real chiavdf proof needs a Python with chiavdf (SD_PROVER_PYTHON); without one these tests are skipped.
const PY = process.env.SD_PROVER_PYTHON || "python3"
const python = spawnSync(PY, ["-c", "import chiavdf"]).status === 0

describe.runIf(python)("verification schedule over a real offline proof", () => {
  // Computed in beforeAll: vitest runs a skipped suite's body to collect it, and this needs chiavdf.
  let proof: any
  beforeAll(() => { proof = prove("5a".repeat(32), 20_000) }, 60_000)

  it("encode, prime steps, then exponent chunks, ending in Done, within the ceiling", async () => {
    // A size-only stand-in for the chain's evaluation: at most 40 hints per prime step.
    const steps = await schedule(proof, async (c: any) => c.kind === "exp" || c.hints.length <= 40)
    expect(steps.length).toBeLessThanOrEqual(STEP_CEILING)
    expect(steps.at(-1)!.next).toEqual({ kind: "done" })
    expect(steps.filter((s: any) => s.kind === "exp").length).toBe(proof.chunks.length)
    const kinds = steps.map((s: any) => s.kind)
    // Encode first (the BQFC check), then the discriminant, then the challenge prime.
    expect(kinds[0]).toBe("encode")
    expect(kinds.lastIndexOf("encode")).toBe(0)
    expect(kinds.indexOf("ell")).toBeGreaterThan(kinds.lastIndexOf("disc"))
    // Every next phase and hint list encodes as the on-chain Phase / Step.
    for (const s of steps) {
      expect(() => serializeData(A.phase(s.next))).not.toThrow()
      expect(() => serializeData(A.spendAction.progress(0, s.n, s.hints))).not.toThrow()
    }
    expect(() => serializeData(A.verifyData({ terms: A.termsFor("00".repeat(24), { key: "c1".repeat(28) }, { price: 1_000_000n, opens: -3_600_000n, close: 0n }, A.TIMING), root: proof.root, total: 1, ...beginFields(proof), phase: steps[0].next, anchor: { txHash: "00".repeat(32), outputIndex: 0 }, starter: { key: "c1".repeat(28) } }))).not.toThrow()
  }, 60_000)

  it("fails closed when nothing fits; never loosens the limit", async () => {
    await expect(schedule(proof, async () => false)).rejects.toThrow(/no feasible/)
    await expect(schedule(proof, async (c: any) => c.kind !== "exp")).rejects.toThrow(/no feasible chunk/)
    await expect(schedule(proof, async (c: any) => c.kind === "exp" || c.hints.length <= 1)).rejects.toThrow(/ceiling/)
  }, 60_000)
})
