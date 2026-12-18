// Offline worker tests: real MeshJS builds, real compiled V3 scripts, a real
// chiavdf proof at a short T (skipped without chiavdf), an in-memory provider
// and a fake evaluator. No network, devnet or public chain.
import { describe, expect, it, beforeEach } from "vitest"
import { spawnSync } from "node:child_process"
import { serializeData } from "@meshsdk/core"
import * as A from "../chain/abi.mjs"
import * as P from "../chain/plans.mjs"
import { decodeDatum, toBech32, fromMesh } from "../chain/decode.mjs"
import { prove, schedule, expPhase } from "../chain/steps.mjs"
import { createChainReader } from "../adapters/chain-reader.mjs"
import { decide, createWorker, startPhase, rootAfterSeal, GUARD, WORKER_FEE_CAP, effectsMatch } from "./worker.mjs"
import { proverSplit } from "../../exp-steps.mjs"
import { PROVER, maxDigits } from "../chain/resume.mjs"
import { hasBlueprint, scripts, manifest, world, ref, T0, NET, TEST_ITERATIONS, settingsDatum, meshBuilder, fakeEvaluate, tracking } from "./world.test-helper.mjs"

const python = process.env.SD_PROVER_PYTHON || "python3"
const chia = spawnSync(python, ["-c", "import chiavdf"]).status === 0
const creator = { key: "c1".repeat(28), stake: null }
const buyer = { key: "b1".repeat(28), stake: null }
const workerKey = { key: "e1".repeat(28), stake: null }
const addr = (a: any) => toBech32(a, NET)
const PRICE = 10_000_000n
const proveT = (root: string) => prove(root, TEST_ITERATIONS)

describe("worker schedule bookkeeping", () => {
  it.runIf(chia)("each scheduled step starts where the previous one ended", async () => {
    const proof = proveT("5a".repeat(32))
    const steps = await schedule(proof, async (c: any) => c.kind === "exp" || c.kind === "encode" || c.hints.length <= 40)
    expect(steps[0].kind).toBe("encode")
    expect(startPhase(proof, steps[1])).toEqual({ kind: "disc", counter: 0, rounds: 0 })
    for (let k = 2; k < steps.length; k++) {
      expect(serializeData(A.phase(startPhase(proof, steps[k])))).toBe(serializeData(A.phase(steps[k - 1].next)))
    }
  }, 60_000)
})

describe("worker fee cap", () => {
  it("covers a checkpoint at the guard on mainnet parameters, with headroom", () => {
    // 44/B + 155,381; 15/B of referenced scripts; 0.0577/mem; 0.0000721/step.
    const fee = 44 * GUARD.bytes + 155_381 + 15 * (14_726 + 5_954) + 0.0577 * 8_250_000 + 0.0000721 * 5_000_000_000
    expect(fee).toBeLessThan(2_000_000)
    expect(Number(WORKER_FEE_CAP)).toBeGreaterThan(fee * 1.25)
  })
})

describe.runIf(hasBlueprint)("worker (offline)", () => {
  const s = scripts()
  const m = manifest(s)
  let w: any, reader: any, ctx: any

  beforeEach(() => {
    w = world(s)
    reader = createChainReader({ provider: w.provider, manifest: m })
    ctx = reader.ctx
    w.put(ref(30), addr(workerKey), 60_000_000n)
    w.put(ref(31), addr(workerKey), 40_000_000n)
  })

  const costly = (_r: any) => ({ mem: 300_000, steps: 100_000_000 })
  const wallet = () => ({ address: addr(workerKey), utxos: () => w.provider.fetchAddressUTxOs(addr(workerKey)) })
  const worker = (evaluate: any = fakeEvaluate(costly), opts: any = {}) => createWorker({
    reader, meshBuilder: tracking(meshBuilder()), evaluate, prove: proveT, wallet: wallet(), nonce: () => "4e".repeat(32), ...opts,
  })

  function draw(k: number, cap: number | null = 10) {
    const seed = { ref: ref(1), address: creator, lovelace: 40_000_000n, assets: {} }
    const factory = { ref: ref(7), address: { script: ctx.factory }, lovelace: 2_000_000n, assets: { [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n }, datum: { drawPolicy: ctx.policy, preset: 3n } }
    const settings = { ref: ref(8), datum: decodeDatum("settings", serializeData(settingsDatum())) }
    const c = P.create(ctx, { creator, seed, factory, settings, nowMs: T0, price: PRICE, close: T0 + 3_600_000n, maxIssued: cap })
    w.apply(c)
    const order = () => w.apply(P.placeOrder(ctx, { terms: c.terms, owner: buyer, holder: buyer }))
    return { c, order, fill: async () => {
      for (let i = 0; i < k; i++) {
        order()
        const st = await reader.drawState(c.drawId)
        w.apply(P.fill(ctx, { node: P.fillTarget(st), order: st.orders[0], nowMs: T0 + 60_000n }))
      }
    } }
  }

  it("refuses a manifest for an unknown network", () => {
    expect(() => createWorker({ reader: { ...reader, manifest: { ...m, network: "preview" } }, meshBuilder: null, evaluate: null, wallet: null })).toThrow(/network/)
  })

  it("decides each phase from chain state, contributing once in the seal window", async () => {
    const { c, order } = draw(0)
    const t = c.terms
    order()
    expect(decide(ctx, await reader.drawState(c.drawId), T0 + 1000n).job).toBe("fill")
    const st = await reader.drawState(c.drawId)
    w.apply(P.fill(ctx, { node: st.node, order: st.orders[0], nowMs: T0 + 60_000n }))
    let s1 = await reader.drawState(c.drawId)
    expect(decide(ctx, s1, t.close).job).toBe("contribute")
    expect(decide(ctx, s1, t.close, { contributed: true }).job).toBe("wait")
    // Too little time left for a contribution to land.
    expect(decide(ctx, s1, t.sealEnd - 30_000n).job).toBe("wait")
    expect(decide(ctx, s1, t.sealEnd).job).toBe("merge")
    w.apply(P.merge(ctx, { nodes: [s1.node], byH: s1.byH, nowMs: t.sealEnd }))
    s1 = await reader.drawState(c.drawId)
    expect(decide(ctx, s1, t.sealEnd).job).toBe("begin")
    // Unsettled at R: record the node count (the refund path's closes need it).
    expect(decide(ctx, s1, t.refundAt).job).toBe("count")
  })

  it("an order for another price is never filled", async () => {
    const { c } = draw(0)
    w.apply(P.placeOrder(ctx, { terms: { ...c.terms, price: PRICE + 1n }, owner: buyer, holder: buyer }))
    expect(decide(ctx, await reader.drawState(c.drawId), T0 + 1000n).job).toBe("wait")
  })

  it("zero sales: no contribution and no merge before R; then merge, count and close", async () => {
    const { c } = draw(0)
    const R = c.terms.refundAt
    let s0 = await reader.drawState(c.drawId)
    expect(decide(ctx, s0, c.terms.close).job).toBe("wait")
    expect(decide(ctx, s0, c.terms.sealEnd).job).toBe("wait")
    const m = decide(ctx, s0, R)
    expect(m.job).toBe("merge")
    w.apply(m.plan)
    s0 = await reader.drawState(c.drawId)
    const n = decide(ctx, s0, R)
    expect(n.job).toBe("count")
    w.apply(n.plan)
    s0 = await reader.drawState(c.drawId)
    const d = decide(ctx, s0, R)
    expect(d.job).toBe("close")
    expect(d.plan.outputs[1]).toMatchObject({ address: creator, lovelace: 3_000_000n })
    w.apply(d.plan)
    expect(decide(ctx, await reader.drawState(c.drawId), R).job).toBe("reclaim_pending")
  })

  it("splits when orders outnumber open shards, rewarding itself; merges the tree bottom-up within the guard", async () => {
    const { c, order } = draw(0, null)
    const t = c.terms
    order(); order(); order()
    const wk = worker(fakeEvaluate(costly), { execute: async (_b: any, plan: any) => ({ kind: "accepted", txHash: w.apply(plan).txHash }) })
    const f = await wk.runStep(c.drawId, T0 + 1000n)
    expect(f.job).toBe("fill")
    expect(f.reason).toMatch(/split/)
    expect(f.plan.outputs[4]).toMatchObject({ address: workerKey, lovelace: 1_000_000n })
    let st = await reader.drawState(c.drawId)
    expect(st.nodes.map((u: any) => u.datum.h)).toEqual([1, 2, 3])
    // Two orders left, three open leaves: plain fills, spread over the children.
    expect(decide(ctx, st, T0 + 1000n, { rewardee: workerKey }).plan.split).toBeUndefined()
    for (let i = 0; i < 2; i++) {
      st = await reader.drawState(c.drawId)
      w.apply(P.fill(ctx, { node: P.fillTarget(st), order: st.orders[0], nowMs: T0 + 60_000n }))
    }
    st = await reader.drawState(c.drawId)
    expect(st.nodes.map((u: any) => u.datum.sold)).toEqual([1, 1, 1])
    const planned = rootAfterSeal(ctx, st)
    const leaves = decide(ctx, st, t.sealEnd)
    expect(leaves.job).toBe("merge")
    expect(leaves.plan.nodes).toEqual([3, 2])
    w.apply(leaves.plan)
    st = await reader.drawState(c.drawId)
    const root = decide(ctx, st, t.sealEnd)
    expect(root.plan.nodes).toEqual([1])
    expect(root.plan.reads.map((u: any) => u.datum.h)).toEqual([2, 3])
    w.apply(root.plan)
    st = await reader.drawState(c.drawId)
    expect(P.transcriptOf(ctx, st.node)).toEqual({ root: planned, total: 3 })
    expect(decide(ctx, st, t.sealEnd).job).toBe("begin")
  })

  it("contributes its own nonce once, then waits", async () => {
    const { c, fill } = draw(1)
    await fill()
    let id: any
    const wk = worker(fakeEvaluate(costly), { execute: async (_b: any, plan: any) => { id = w.apply(plan); return { kind: "accepted", txHash: id.txHash } } })
    const before = (await reader.drawState(c.drawId)).node.datum
    const r = await wk.runStep(c.drawId, c.terms.close)
    expect(r.job).toBe("contribute")
    const node = (await reader.drawState(c.drawId)).node.datum
    expect(node.contributions).toBe(1)
    expect(node.acc).toBe(A.sealAcc(before.acc, "4e".repeat(32)))
    // Delivered: no second contribution once the hash is reconciled.
    w.txs.set(id.txHash, { block: "bb".repeat(32), slot: 1, block_height: 6_000_000, valid_contract: true })
    w.setTip({ height: 6_000_002 })
    expect((await wk.runStep(c.drawId, c.terms.close + 1000n)).job).toBe("confirmed")
    expect((await wk.runStep(c.drawId, c.terms.close + 1000n)).job).toBe("wait")
  })

  it("merge builds within the guard and starts proving the fixed root at once", async () => {
    const { c, fill } = draw(1)
    await fill()
    const asked: string[] = []
    const prover = { ensure: (root: string) => { asked.push(root); return { state: "running", sinceMs: 0 } }, status: () => ({ state: "none" }) }
    const st = await reader.drawState(c.drawId)
    const r = await worker(fakeEvaluate(costly), { prover }).runStep(c.drawId, c.terms.sealEnd)
    expect(r.job).toBe("merge")
    expect(r.bytes).toBeLessThan(GUARD.bytes)
    w.apply(r.plan)
    const after = await reader.drawState(c.drawId)
    expect(asked).toEqual([rootAfterSeal(ctx, st)])
    expect(P.transcriptOf(ctx, after.node).root).toBe(asked[0])
  })

  it("begin waits for the background proof and says when settlement must happen", async () => {
    const { c, fill } = draw(1)
    await fill()
    const st = await reader.drawState(c.drawId)
    w.apply(P.merge(ctx, { nodes: [st.node], byH: st.byH, nowMs: c.terms.sealEnd }))
    const running = { ensure: () => ({ state: "running", sinceMs: Number(c.terms.sealEnd) }), status: () => ({ state: "running" }) }
    const r = await worker(fakeEvaluate(costly), { prover: running }).runStep(c.drawId, c.terms.sealEnd + 1_800_000n)
    expect(r.job).toBe("proving")
    expect(r.reason).toMatch(/30 min/)
    expect(r.reason).toContain(new Date(Number(c.terms.refundAt)).toISOString())
    const failed = { ensure: () => ({ state: "failed", reason: "boom" }), status: () => ({ state: "failed" }) }
    const f = await worker(fakeEvaluate(costly), { prover: failed }).runStep(c.drawId, c.terms.sealEnd)
    expect(f.job).toBe("blocked")
    expect(f.reason).toMatch(/refunds/)
  })

  it("a draw that was not settled in time is reported as missed", async () => {
    const { c, fill } = draw(1)
    await fill()
    const st = await reader.drawState(c.drawId)
    w.apply(P.merge(ctx, { nodes: [st.node], byH: st.byH, nowMs: c.terms.sealEnd }))
    const running = { ensure: () => ({ state: "running", sinceMs: 0 }), status: () => ({ state: "running" }) }
    const wk = worker(fakeEvaluate(costly), { prover: running })
    expect((await wk.runStep(c.drawId, c.terms.sealEnd)).job).toBe("proving")
    const r = await wk.runStep(c.drawId, c.terms.refundAt)
    expect(r.job).toBe("count")
    expect(r.missed).toBeTruthy()
    expect(r.reason).toMatch(/the draw refunds/)
  })

  it.runIf(chia)("begin, encode, checkpoints within the guard with the verifier withdrawal, then settle and sweep", async () => {
    const { c, fill } = draw(2)
    await fill()
    const t = c.terms
    const st = await reader.drawState(c.drawId)
    w.apply(P.merge(ctx, { nodes: [st.node], byH: st.byH, nowMs: t.sealEnd }))
    const b = await worker().runStep(c.drawId, t.sealEnd)
    expect(b.job).toBe("begin")
    expect(b.plan.verify.phase).toEqual({ kind: "encode" })
    w.apply(b.plan)
    const real = proveT(b.plan.verify.root)
    const short = { ...real, hints: { 1024: real.hints[1024].slice(0, 3), 264: real.hints[264].slice(0, 2) } }
    const byHints = async (txCbor: string) => (fakeEvaluate.lastBuilt?.redeemers ?? []).map((r: any) => ({ tag: r.tag, index: r.index, mem: Math.round(txCbor.length * 150), steps: Math.round(txCbor.length * 60_000) }))
    const pw = worker(byHints, { prove: () => short, meshBuilder: tracking(meshBuilder()) })
    const first = await pw.runStep(c.drawId, t.sealEnd + 60_000n)
    expect(first.job).toBe("progress")
    expect(first.step.from).toBe("encode")
    expect(first.plan.verifier).toMatchObject({ hash: ctx.verifier })
    expect(fakeEvaluate.lastBuilt.redeemers.map((r: any) => String(r.tag).toLowerCase()).sort()).toEqual(["reward", "spend"])
    let r = first
    for (let i = 0; i < 80 && r.job === "progress"; i++) {
      expect(r.units.mem).toBeLessThanOrEqual(GUARD.mem)
      expect(r.units.steps).toBeLessThanOrEqual(GUARD.cpu)
      w.apply(r.plan)
      r = await pw.runStep(c.drawId, t.sealEnd + 60_000n)
    }
    expect(`${r.job}: ${r.reason}`).toMatch(/^settle/)
    expect(r.plan.outputs[1]).toMatchObject({ address: workerKey, lovelace: 12_000_000n })
    w.apply(r.plan)
    expect((await pw.runStep(c.drawId, t.sealEnd + 120_000n)).job).toBe("claim_pending")
    // The winner claims the seed; the worker then sweeps the ticket money to them.
    const after = await reader.drawState(c.drawId)
    const won = A.locate(after.pot.datum.status.winner, new Map(after.nodes.map((u: any) => [u.datum.h, u.datum])))
    const name = A.receiptName(c.drawId, won.h, won.i)
    const held = (await w.provider.fetchAddressUTxOs(addr(buyer))).find((u: any) => u.output.amount.some((a: any) => a.unit === ctx.policy + name))
    w.apply(P.claim(ctx, { pot: after.pot, receipt: fromMesh(held, ctx), byH: after.byH }))
    const sw = await pw.runStep(c.drawId, t.sealEnd + 120_000n)
    expect(sw.job).toBe("sweep")
    expect(sw.plan.outputs[1]).toMatchObject({ address: buyer, lovelace: 2n * PRICE })
    w.apply(sw.plan)
    expect((await pw.runStep(c.drawId, t.sealEnd + 120_000n)).job).toBe("reclaim_pending")
  }, 240_000)

  async function verifying(k: number) {
    const { c, fill } = draw(k)
    await fill()
    const t = c.terms
    const st = await reader.drawState(c.drawId)
    w.apply(P.merge(ctx, { nodes: [st.node], byH: st.byH, nowMs: t.sealEnd }))
    const b = await worker().runStep(c.drawId, t.sealEnd)
    w.apply(b.plan)
    return { c, t, root: b.plan.verify.root }
  }

  it.runIf(chia)("a checkpoint within the guard builds; one at the guard is blocked by the margin", async () => {
    const { c, t } = await verifying(2)
    const r = await worker(fakeEvaluate({ mem: GUARD.mem / 2, steps: GUARD.cpu / 2 })).runStep(c.drawId, t.sealEnd + 60_000n)
    expect(r.job).toBe("progress")
    const over = worker(fakeEvaluate({ mem: GUARD.mem, steps: GUARD.cpu }))
    expect((await over.runStep(c.drawId, t.sealEnd + 60_000n)).job).toBe("blocked")
  }, 120_000)

  it.runIf(chia)("recovery: resumes from an exponent checkpoint another worker wrote with a different chunk size", async () => {
    const { c, t, root } = await verifying(2)
    const proof = proveT(root)
    const split = proverSplit(PROVER, proof)
    const theirs = split(proof.chunks[0], [7])[0]
    const st = await reader.drawState(c.drawId)
    const v = st.verifies[0]
    w.apply(P.progress(ctx, { verify: v, pot: st.pot, step: { n: 7, hints: 0n }, next: { ...v.datum, phase: expPhase(theirs.out) }, nowMs: t.sealEnd + 1000n }))
    const sized = async () => (fakeEvaluate.lastBuilt?.redeemers ?? []).map((r: any) => ({ tag: r.tag, index: r.index, mem: 300_000, steps: 100_000_000 }))
    const r = await worker(sized).runStep(c.drawId, t.sealEnd + 60_000n)
    expect(r.job).toBe("progress")
    const n = r.step.n
    expect(n).toBe(maxDigits(proof, Number(expPhase(theirs.out).bit)))
    const canonical = expPhase(split(proof.chunks[0], [7 + n])[0].out)
    expect(serializeData(A.phase(r.plan.outputs[0].decoded.phase))).toBe(serializeData(A.phase(canonical)))
  }, 240_000)

  it.runIf(chia)("stops on a live checkpoint that is not the canonical walk", async () => {
    const { c, t, root } = await verifying(2)
    const proof = proveT(root)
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
    const withExecute = (execute: any) => worker(fakeEvaluate(costly), { execute, prover: { ensure: () => ({ state: "running" }), status: () => ({ state: "running" }) } })

    it("an explicit ledger reject stops the worker for that draw", async () => {
      const c = await merging()
      const wk = withExecute(async () => ({ kind: "rejected", reason: "BadInputsUTxO" }))
      expect(await wk.runStep(c.drawId, c.terms.sealEnd)).toMatchObject({ job: "halted", status: "rejected" })
      expect((await wk.runStep(c.drawId, c.terms.sealEnd)).job).toBe("halted")
    })

    it("unknown delivery stops new work, keeps tracking, and never reports confirmed without depth and effects", async () => {
      const c = await merging()
      const wk = withExecute(async () => ({ kind: "unknown", txHash: "ab".repeat(32), reason: "timeout" }))
      expect(await wk.runStep(c.drawId, c.terms.sealEnd)).toMatchObject({ job: "stopped", status: "unknown" })
      expect(await wk.runStep(c.drawId, c.terms.sealEnd)).toMatchObject({ job: "stopped", status: "unknown" })
      w.txs.set("ab".repeat(32), { block: "bb".repeat(32), slot: 1, block_height: 6_000_000, valid_contract: true })
      expect(await wk.runStep(c.drawId, c.terms.sealEnd)).toMatchObject({ job: "await_confirmation", status: "included", depth: 1 })
      w.setTip({ height: 6_000_002 })
      expect(await wk.runStep(c.drawId, c.terms.sealEnd)).toMatchObject({ status: "included", reason: "effects not verified" })
    })

    it("accepted: submitted, then confirmed only at depth 3 with the planned outputs", async () => {
      const c = await merging()
      let id: any = null
      const s0 = await reader.drawState(c.drawId)
      const plan = decide(ctx, s0, c.terms.sealEnd).plan
      const wk = withExecute(async () => { id = w.apply(plan!); return { kind: "accepted", txHash: id.txHash } })
      const r = await wk.runStep(c.drawId, c.terms.sealEnd)
      expect(r).toMatchObject({ job: "merge", status: "submitted" })
      w.txs.set(id.txHash, { block: "bb".repeat(32), slot: 1, block_height: 6_000_000, valid_contract: true })
      expect((await wk.runStep(c.drawId, c.terms.sealEnd)).status).toBe("included")
      w.setTip({ height: 6_000_002 })
      expect(await wk.runStep(c.drawId, c.terms.sealEnd)).toMatchObject({ job: "confirmed", status: "confirmed", depth: 3 })
      expect(effectsMatch(plan, await reader.txOutputs(id.txHash))).toBe(true)
    })

    it("a confirmed script failure halts and records possible collateral loss", async () => {
      const c = await merging()
      const wk = withExecute(async () => ({ kind: "accepted", txHash: "cd".repeat(32) }))
      await wk.runStep(c.drawId, c.terms.sealEnd)
      w.txs.set("cd".repeat(32), { block: "bb".repeat(32), slot: 1, block_height: 6_000_000, valid_contract: false })
      expect(await wk.runStep(c.drawId, c.terms.sealEnd)).toMatchObject({ job: "halted", status: "failed" })
    })
  })
})
