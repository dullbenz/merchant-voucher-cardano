import { describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { serializeData } from "@meshsdk/core"
import * as A from "./abi.mjs"
import { prove, schedule, STEP_CEILING, beginFields } from "./steps.mjs"

const python = spawnSync("python3", ["--version"]).status === 0

describe.runIf(python)("verification schedule over a real offline proof", () => {
  const proof = prove("5a".repeat(32))

  it("prime steps, then exponent chunks, ending in Done, within the ceiling", async () => {
    // A size-only stand-in for the chain's evaluation: at most 40 hints per prime step.
    const steps = await schedule(proof, async (c: any) => c.kind === "exp" || c.hints.length <= 40)
    expect(steps.length).toBeLessThanOrEqual(STEP_CEILING)
    expect(steps.at(-1)!.next).toEqual({ kind: "done" })
    expect(steps.filter((s: any) => s.kind === "exp").length).toBe(proof.chunks.length)
    const kinds = steps.map((s: any) => s.kind)
    expect(kinds.indexOf("ell")).toBeGreaterThan(kinds.lastIndexOf("disc"))
    // Every next phase and hint list encodes as the on-chain Phase / Step.
    for (const s of steps) {
      expect(() => serializeData(A.phase(s.next))).not.toThrow()
      expect(() => serializeData(A.spendAction.progress(0, s.n, s.hints))).not.toThrow()
    }
    expect(() => serializeData(A.verifyData({ terms: A.presetTerms("00".repeat(24), { key: "c1".repeat(28) }, 0n), root: proof.root, total: 1, ...beginFields(proof), phase: steps[0].next, anchor: { txHash: "00".repeat(32), outputIndex: 0 }, starter: { key: "c1".repeat(28) } }))).not.toThrow()
  }, 60_000)

  it("fails closed when nothing fits; never loosens the limit", async () => {
    await expect(schedule(proof, async () => false)).rejects.toThrow(/no feasible/)
    await expect(schedule(proof, async (c: any) => c.kind !== "exp")).rejects.toThrow(/no feasible chunk/)
    await expect(schedule(proof, async (c: any) => c.kind === "exp" || c.hints.length <= 1)).rejects.toThrow(/ceiling/)
  }, 60_000)
})
