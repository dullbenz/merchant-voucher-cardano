// Offline worker tests: real MeshJS builds, real compiled scripts, a real
// offline prover run, an in-memory provider and a fake evaluator whose cost
// grows with the hints. No network, devnet or Preprod.
import { describe, expect, it, beforeEach } from "vitest"
import { spawnSync } from "node:child_process"
import { serializeData } from "@meshsdk/core"
import * as A from "../chain/abi.mjs"
import * as P from "../chain/plans.mjs"
import { toBech32 } from "../chain/decode.mjs"
import { prove, schedule } from "../chain/steps.mjs"
import { createChainReader } from "../adapters/chain-reader.mjs"
import { decide, createWorker, startPhase, GUARD, effectsMatch } from "./worker.mjs"
import { expPhase } from "../chain/steps.mjs"
import { proverSplit } from "../../exp-steps.mjs"
import { PROVER, maxDigits } from "../chain/resume.mjs"
import { hasBlueprint, scripts, manifest, world, ref, T0, meshBuilder, fakeEvaluate, tracking } from "../adapters/world.test-helper.mjs"

const python = spawnSync("python3", ["--version"]).status === 0
const creator = { key: "c1".repeat(28), stake: null }
const buyer = { key: "b1".repeat(28), stake: null }
const workerKey = { key: "e1".repeat(28), stake: null }

describe("worker schedule bookkeeping", () => {
  it.runIf(python)("each scheduled step starts where the previous one ended", async () => {
    const proof = prove("5a".repeat(32))
    const steps = await schedule(proof, async (c: any) => c.kind === "exp" || c.hints.length <= 40)
    expect(startPhase(proof, steps[0])).toEqual({ kind: "disc", counter: 0, rounds: 0 })
    for (let k = 1; k < steps.length; k++) {
      expect(serializeData(A.phase(startPhase(proof, steps[k])))).toBe(serializeData(A.phase(steps[k - 1].next)))
    }
  }, 60_000)
})

describe.runIf(hasBlueprint)("worker (offline)", () => {
  const s = scripts()
  const m = manifest(s)
  let w: any, reader: any, ctx: any

  beforeEach(() => {
    w = world(s)
    reader = createChainReader({ provider: w.provider, manifest: m })
    ctx = reader.ctx
    w.put(ref(30), toBech32(workerKey), 60_000_000n)
    w.put(ref(31), toBech32(workerKey), 40_000_000n)
  })

  // Cost model of the fake evaluator: grows with hints, so the guard binds.
  const costly = (_r: any) => ({ mem: 300_000, steps: 100_000_000 })
  const worker = (evaluate = fakeEvaluate(costly), prove?: any) => createWorker({
    reader, meshBuilder: tracking(meshBuilder()), evaluate, ...(prove && { prove }),
    wallet: { address: toBech32(workerKey), utxos: () => w.provider.fetchAddressUTxOs(toBech32(workerKey)) },
  })

  function draw(k: number) {
    const seed = { ref: ref(1), address: creator, lovelace: 40_000_000n, assets: {} }
    const factory = { ref: ref(7), address: { script: ctx.factory }, lovelace: 2_000_000n, assets: { [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n }, datum: { drawPolicy: ctx.policy, preset: 1n, remaining: 8n, admissionsEnd: T0 + 604_800_000n } }
    const c = P.create(ctx, { creator, seed, factory, settings: { ref: ref(8) }, nowMs: T0 })
    w.apply(c)
    return { c, fill: async () => {
      for (let i = 0; i < k; i++) {
        w.apply(P.placeOrder(ctx, { drawId: c.drawId, owner: buyer, holder: buyer }))
        const st = await reader.drawState(c.drawId)
        w.apply(P.fill(ctx, { node: st.node, order: st.orders[0], nowMs: T0 + 60_000n }))
      }
    } }
  }

  it("refuses a manifest that is not Preprod", () => {
    expect(() => createWorker({ reader: { ...reader, manifest: { ...m, network: "preview" } }, meshBuilder: null, evaluate: null, wallet: null })).toThrow(/Preprod-only/)
  })

  it("decides each phase from chain state and never contributes", async () => {
    const { c, fill } = draw(0)
    const t = c.terms
    w.apply(P.placeOrder(ctx, { drawId: c.drawId, owner: buyer, holder: buyer }))
    expect(decide(ctx, await reader.drawState(c.drawId), T0 + 1000n).job).toBe("fill")
    void fill
    const st = await reader.drawState(c.drawId)
    w.apply(P.fill(ctx, { node: st.node, order: st.orders[0], nowMs: T0 + 60_000n }))
    let s1 = await reader.drawState(c.drawId)
    expect(decide(ctx, s1, t.close).job).toBe("wait")
    expect(decide(ctx, s1, t.close).reason).toMatch(/does not contribute/)
    expect(decide(ctx, s1, t.sealEnd).job).toBe("merge")
    w.apply(P.merge(ctx, { node: s1.node, nowMs: t.sealEnd }))
    s1 = await reader.drawState(c.drawId)
    expect(decide(ctx, s1, t.sealEnd).job).toBe("begin")
    expect(decide(ctx, s1, t.refundAt).job).toBe("refunds_pending")
  })

  it("timeout path: close once every receipt is refunded; zero sales wait for R", async () => {
    const { c } = draw(0)
    const s0 = await reader.drawState(c.drawId)
    expect(decide(ctx, s0, c.terms.sealEnd).job).toBe("merge")
    const d = decide(ctx, s0, c.terms.refundAt)
    expect(d.job).toBe("close")
    expect(d.plan.outputs[1]).toMatchObject({ address: creator, lovelace: 3_000_000n })
  })

  it("merge step builds with real MeshJS within the guard", async () => {
    const { c, fill } = draw(1)
    await fill()
    const r = await worker().runStep(c.drawId, c.terms.sealEnd)
    expect(r.job).toBe("merge")
    expect(r.bytes).toBeLessThan(GUARD.bytes)
  })

  it.runIf(python)("begin, scheduled checkpoints within the guard, then settle and sweep", async () => {
    const { c, fill } = draw(2)
    await fill()
    const t = c.terms
    let st = await reader.drawState(c.drawId)
    w.apply(P.merge(ctx, { node: st.node, nowMs: t.sealEnd }))
    // Begin: the worker funds the deposit from its own wallet and proves offline.
    const wk = worker(fakeEvaluate((r: any) => ({ mem: 300_000, steps: 100_000_000 })))
    const b = await wk.runStep(c.drawId, t.sealEnd)
    expect(b.job).toBe("begin")
    w.apply(b.plan)
    // The size-binding fake evaluator: cost grows with transaction size.
    const byHints = async (txCbor: string) => (fakeEvaluate.lastBuilt?.redeemers ?? []).map((r: any) => ({ tag: r.tag, index: r.index, mem: Math.round(txCbor.length * 150), steps: Math.round(txCbor.length * 60_000) }))
    // A short proof keeps the probe count small; the real proof's bookkeeping
    // is covered above. The fake evaluator never checks the mathematics.
    const real = prove(b.plan.verify.root)
    const short = { ...real, hints: { 1024: real.hints[1024].slice(0, 3), 264: real.hints[264].slice(0, 2) } }
    const pw = worker(byHints as any, () => short)
    const first = await pw.runStep(c.drawId, t.sealEnd + 60_000n)
    expect(first.job).toBe("progress")
    expect(first.units.mem).toBeLessThanOrEqual(GUARD.mem)
    expect(first.units.steps).toBeLessThanOrEqual(GUARD.cpu)
    expect(first.step.from).toBe("disc")
    expect(first.step.evaluations).toBeLessThanOrEqual(8)
    // Advance to the last checkpoint by applying the planned outputs.
    let r = first
    for (let i = 0; i < 60 && r.job === "progress"; i++) {
      w.apply(r.plan)
      r = await pw.runStep(c.drawId, t.sealEnd + 60_000n)
    }
    expect(`${r.job}: ${r.reason}`).toMatch(/^settle/)
    expect(r.plan.outputs[1]).toMatchObject({ address: workerKey, lovelace: 12_000_000n })
    w.apply(r.plan)
    const sw = await pw.runStep(c.drawId, t.sealEnd + 120_000n)
    expect(sw.job).toBe("sweep")
    w.apply(sw.plan)
    expect((await pw.runStep(c.drawId, t.sealEnd + 120_000n)).job).toBe("claim_pending")
  }, 240_000)

  // Shared setup: a sold, frozen draw with a begun verification at `phase`.
  async function verifying(k: number, phase?: any) {
    const { c, fill } = draw(k)
    await fill()
    const t = c.terms
    let st = await reader.drawState(c.drawId)
    w.apply(P.merge(ctx, { node: st.node, nowMs: t.sealEnd }))
    const b = await worker().runStep(c.drawId, t.sealEnd)
    if (phase) b.plan.outputs[0] = { ...b.plan.outputs[0], datum: A.verifyData({ ...b.plan.verify, phase }), decoded: { ...b.plan.verify, phase } }
    w.apply(b.plan)
    return { c, t, root: b.plan.verify.root }
  }

  it.runIf(python)("the maximum measured checkpoint fits both declared transaction ceilings", async () => {
    const { c, t } = await verifying(2)
    const w = worker(fakeEvaluate({ mem: GUARD.mem, steps: GUARD.cpu }))
    const r = await w.runStep(c.drawId, t.sealEnd + 60_000n)
    expect(r.job).toBe("progress")
    expect(Number(fakeEvaluate.lastBuilt.exUnits.mem)).toBe(4_908_800)
    expect(Number(fakeEvaluate.lastBuilt.exUnits.steps)).toBe(2_932_800_000)
    const over = worker(fakeEvaluate({ mem: GUARD.mem + 1, steps: GUARD.cpu }))
    expect((await over.runStep(c.drawId, t.sealEnd + 60_000n)).job).toBe("blocked")
  }, 120_000)

  it.runIf(python)("recovery: resumes from a checkpoint another worker wrote with a different chunk size", async () => {
    // Deterministic: the other worker's exponent step consumed 7 digits (not the
    // prover's greedy chunk); its checkpoint is authentic, so ours continues it.
    const { c, t, root } = await verifying(2)
    const proof = prove(root)
    const split = proverSplit(PROVER, proof)
    const theirs = split(proof.chunks[0], [7])[0]
    const st = await reader.drawState(c.drawId)
    const v = st.verifies[0]
    // Their transaction, applied as the chain would hold it.
    w.apply(P.progress(ctx, { verify: v, pot: st.pot, step: { n: 7, hints: 0n }, next: { ...v.datum, phase: expPhase(theirs.out) }, nowMs: t.sealEnd + 1000n }))
    // Our worker, with a constant cost under the guard: the largest span from
    // their bit fits on the first probe (shrinking is covered in resume.test.ts).
    const sized = async () => (fakeEvaluate.lastBuilt?.redeemers ?? []).map((r: any) => ({ tag: r.tag, index: r.index, mem: 300_000, steps: 100_000_000 }))
    let calls = 0
    const counted = async () => { calls++; return sized() }
    const ours = createWorker({ reader, meshBuilder: tracking(meshBuilder()), evaluate: counted as any, maxEvaluations: 8,
      wallet: { address: toBech32(workerKey), utxos: () => w.provider.fetchAddressUTxOs(toBech32(workerKey)) } })
    const r = await ours.runStep(c.drawId, t.sealEnd + 60_000n)
    expect(r.job).toBe("progress")
    // It starts at their bit, takes the prover's largest span from there in one
    // evaluation, and lands on the canonical walk.
    const n = r.step.n
    expect(n).toBe(maxDigits(proof, Number(expPhase(theirs.out).bit)))
    expect(r.step.evaluations).toBe(1)
    const canonical = expPhase(split(proof.chunks[0], [7 + n])[0].out)
    expect(serializeData(A.phase(r.plan.outputs[0].decoded.phase))).toBe(serializeData(A.phase(canonical)))
    expect(r.step.evaluations).toBeLessThanOrEqual(8)
    expect(calls).toBeLessThanOrEqual(8 + 2) // probes plus the final build's evaluate/rebuild
  }, 240_000)

  it.runIf(python)("stops on a live checkpoint that is not the canonical walk", async () => {
    const { c, t, root } = await verifying(2)
    const proof = prove(root)
    const theirs = proverSplit(PROVER, proof)(proof.chunks[0], [7])[0]
    const bad: any = expPhase(theirs.out)
    bad.acc = [bad.acc[0] + 2n, bad.acc[1]]
    const st = await reader.drawState(c.drawId)
    const v = st.verifies[0]
    w.apply(P.progress(ctx, { verify: v, pot: st.pot, step: { n: 7, hints: 0n }, next: { ...v.datum, phase: bad }, nowMs: t.sealEnd + 1000n }))
    const r = await worker().runStep(c.drawId, t.sealEnd + 60_000n)
    expect(r.job).toBe("blocked")
    expect(r.reason).toMatch(/canonical/)
  }, 240_000)

  describe("delivery", () => {
    async function merging() {
      const { c, fill } = draw(1)
      await fill()
      return c
    }
    const withExecute = (execute: any) => createWorker({ reader, meshBuilder: tracking(meshBuilder()), evaluate: fakeEvaluate(costly), execute,
      wallet: { address: toBech32(workerKey), utxos: () => w.provider.fetchAddressUTxOs(toBech32(workerKey)) } })

    it("an explicit ledger reject stops the worker for that draw", async () => {
      const c = await merging()
      const wk = withExecute(async () => ({ kind: "rejected", reason: "BadInputsUTxO" }))
      const r = await wk.runStep(c.drawId, c.terms.sealEnd)
      expect(r).toMatchObject({ job: "halted", status: "rejected" })
      expect((await wk.runStep(c.drawId, c.terms.sealEnd)).job).toBe("halted")
    })

    it("unknown delivery stops new work, keeps tracking, and never reports confirmed without depth and effects", async () => {
      const c = await merging()
      const wk = withExecute(async () => ({ kind: "unknown", txHash: "ab".repeat(32), reason: "timeout" }))
      const r = await wk.runStep(c.drawId, c.terms.sealEnd)
      expect(r).toMatchObject({ job: "stopped", status: "unknown" })
      // Not seen: still stopped, no new build.
      const again = await wk.runStep(c.drawId, c.terms.sealEnd)
      expect(again).toMatchObject({ job: "stopped", status: "unknown" })
      // Included at depth 1: included, not confirmed.
      w.txs.set("ab".repeat(32), { block: "bb".repeat(32), slot: 1, block_height: 4_000_000, valid_contract: true })
      expect(await wk.runStep(c.drawId, c.terms.sealEnd)).toMatchObject({ job: "await_confirmation", status: "included", depth: 1 })
      // Depth 3 but the outputs are not the plan's: still not confirmed.
      w.setTip({ height: 4_000_002 })
      const d3 = await wk.runStep(c.drawId, c.terms.sealEnd)
      expect(d3).toMatchObject({ status: "included", reason: "effects not verified" })
    })

    it("accepted: submitted, then confirmed only at depth 3 with the planned outputs", async () => {
      const c = await merging()
      let id: any = null
      const wk = withExecute(async () => { id = w.apply(plan!); return { kind: "accepted", txHash: id.txHash } })
      // Capture the plan the worker builds.
      const s0 = await reader.drawState(c.drawId)
      const plan = decide(ctx, s0, c.terms.sealEnd).plan
      const r = await wk.runStep(c.drawId, c.terms.sealEnd)
      expect(r).toMatchObject({ job: "merge", status: "submitted" })
      expect(r.status).not.toBe("confirmed")
      w.txs.set(id.txHash, { block: "bb".repeat(32), slot: 1, block_height: 4_000_000, valid_contract: true })
      expect((await wk.runStep(c.drawId, c.terms.sealEnd)).status).toBe("included")
      w.setTip({ height: 4_000_002 })
      expect(await wk.runStep(c.drawId, c.terms.sealEnd)).toMatchObject({ job: "confirmed", status: "confirmed", depth: 3 })
      expect(effectsMatch(plan, await reader.txOutputs(id.txHash))).toBe(true)
    })

    it("a confirmed script failure halts and records possible collateral loss", async () => {
      const c = await merging()
      const wk = withExecute(async () => ({ kind: "accepted", txHash: "cd".repeat(32) }))
      await wk.runStep(c.drawId, c.terms.sealEnd)
      w.txs.set("cd".repeat(32), { block: "bb".repeat(32), slot: 1, block_height: 4_000_000, valid_contract: false })
      expect(await wk.runStep(c.drawId, c.terms.sealEnd)).toMatchObject({ job: "halted", status: "failed" })
    })
  })
})
