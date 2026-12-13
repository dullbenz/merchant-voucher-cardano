// Permissionless Steel Draw worker (TEST-ADA, Preprod only). Every call
// recomputes from chain state, so a crash or a competing worker never leaves
// it in a wrong state: the next step is whatever the chain now allows.
// It never contributes (contribution is optional for everyone) and never
// signs for a buyer or creator: refunds, claims and reclaims are reported as
// pending for their owners. It pays its own fees and the verification
// deposit (returned at settle or discard) from its own disposable wallet.
//
// Injected: reader (adapters/chain-reader.mjs), meshBuilder, evaluate
// (common.mjs contract, with extra UTxOs for hypothetical checkpoint inputs),
// wallet { address: bech32, utxos(): Mesh UTxOs }, execute(built) -> txHash
// (signs with the worker key and submits; absent in tests), prove (offline).
import { serializeData } from "@meshsdk/core"
import * as A from "../chain/abi.mjs"
import * as P from "../chain/plans.mjs"
import { prove as offlineProve, schedule, expPhase, beginFields } from "../chain/steps.mjs"
import { buildEvaluated, checkedManifest, classify } from "../adapters/common.mjs"

/** The LotBill guard for one checkpoint transaction. Never loosened. */
export const GUARD = Object.freeze({ mem: 4_720_000, cpu: 2_820_000_000, bytes: 15_400 })
const WITNESS_BYTES = 104

/**
 * Pure decision from a draw state at `nowMs`. Returns { job, reason, plan?,
 * nextEligibleMs? }; jobs needing the prover or the schedule return
 * { job: "begin" | "progress", ... } without a plan (runStep builds it).
 */
export function decide(ctx, s, nowMs) {
  const now = BigInt(nowMs)
  if (!s.pot) return { job: "none", reason: "no live pot" }
  const pot = s.pot.datum, t = pot.terms
  const stale = s.verifies.filter(v => now >= t.refundAt || pot.status.kind !== "open")
  if (stale.length) return { job: "discard", reason: "verification can no longer finish", plan: P.discard(ctx, { verify: stale[0], pot: s.pot, nowMs }) }

  if (pot.status.kind === "settled") {
    if (pot.nodeLive) return { job: "sweep", reason: "move sales into the prize", plan: P.sweep(ctx, { pot: s.pot, node: s.node }) }
    return { job: "claim_pending", reason: "the winning receipt's holder signs the claim" }
  }
  if (pot.status.kind === "claimed") return { job: "reclaim_pending", reason: "the creator may reclaim the pot deposit; losing receipts may be burned" }

  // Open pot.
  if (!pot.nodeLive) return { job: "reclaim_pending", reason: "closed after timeout; the creator may reclaim seed and deposit" }
  const n = s.node.datum
  if (now < t.close) {
    const order = s.orders.find(o => o.lovelace === A.ORDER_LOVELACE && Object.keys(o.assets).length === 0)
    if (order && BigInt(n.sold) < A.PRESET.maxIssued) return { job: "fill", reason: "fill a waiting order", plan: P.fill(ctx, { node: s.node, order, nowMs }) }
    return { job: "wait", reason: "sale open", nextEligibleMs: t.close }
  }
  if (now < t.sealEnd) return { job: "wait", reason: "contribution window (optional; the service does not contribute)", nextEligibleMs: t.sealEnd }
  if (now >= t.refundAt) {
    if (n.refunded === n.sold) return { job: "close", reason: "all receipts refunded", plan: P.close(ctx, { pot: s.pot, node: s.node, nowMs }) }
    return { job: "refunds_pending", reason: `${n.sold - n.refunded} receipt(s) to refund; each holder signs`, nextEligibleMs: null }
  }
  if (n.frozen == null) return { job: "merge", reason: "freeze the transcript", plan: P.merge(ctx, { node: s.node, nowMs }) }
  if (Number(n.sold) === 0) return { job: "wait", reason: "no tickets: timeout path only", nextEligibleMs: t.refundAt }
  const done = s.verifies.find(v => v.datum.phase.kind === "done")
  if (done) return { job: "settle", reason: "verification done", plan: P.settle(ctx, { pot: s.pot, verify: done, node: s.node, nowMs }) }
  if (s.verifies.length) return { job: "progress", reason: "advance a checkpoint", verify: s.verifies[0] }
  return { job: "begin", reason: "start verification" }
}

const samePhase = (a, b) => serializeData(A.phase(a)) === serializeData(A.phase(b))

/** The phase a scheduled candidate starts from (inverse of steps.schedule's bookkeeping). */
export function startPhase(proof, c) {
  if (c.kind === "exp") {
    const i = proof.chunks.findIndex(ch => samePhase(expPhase(ch.out), c.next))
    if (i < 0) throw Error("chunk not in proof")
    return expPhase(proof.chunks[i].start)
  }
  const width = c.kind === "disc" ? 1024 : 264
  const count = proof.hints[width].length
  const j = c.next.kind === c.kind ? c.next.counter + c.next.rounds : count + 32
  // Hints cover only the part of [i, j) below `count`; `n` counts the rest.
  const i = c.hints.length > 0 ? Math.min(j, count) - c.hints.length : j - c.n
  return { kind: c.kind, counter: Math.min(i, count), rounds: Math.max(0, i - count) }
}

export function createWorker({ reader, meshBuilder, evaluate, wallet, execute = null, prove = offlineProve, guard = GUARD }) {
  const { ctx } = checkedManifest(reader.manifest)
  const schedules = new Map() // root -> { proof, steps } (a cache; always recomputable)

  const payer = async () => ({ changeAddress: wallet.address, utxos: await wallet.utxos() })
  const fitsOf = r => r.mem <= guard.mem && r.steps <= guard.cpu && r.built.tx.length / 2 + WITNESS_BYTES <= guard.bytes

  async function build(plan, extraUtxos = [], rebuild = true) {
    return buildEvaluated({ meshBuilder, evaluate, plan, scripts: await reader.scripts(), payer: await payer(), extraUtxos, rebuild })
  }

  async function scheduleFor(s, verify, nowMs) {
    const root = verify.datum.root
    if (schedules.has(root)) return schedules.get(root)
    const proof = prove(root)
    const memo = new Map()
    const fits = async c => {
      const key = c.kind + ":" + serializeData(A.phase(c.next)) + ":" + c.hints.length
      if (!memo.has(key)) memo.set(key, await probe(c))
      return memo.get(key)
    }
    const probe = async c => {
      // The checkpoint input as it will be when this step runs.
      const before = { ...verify.datum, phase: startPhase(proof, c) }
      const datum = serializeData(A.verifyData(before))
      const input = { ...verify, datum: before, mesh: { ...verify.mesh, output: { ...verify.mesh.output, plutusData: datum } } }
      const plan = P.progress(ctx, { verify: input, pot: s.pot, step: c, next: { ...before, phase: c.next }, nowMs })
      // One build at the provisional ceiling units; the evaluation is what counts.
      try { return fitsOf(await build(plan, [input.mesh], false)) } catch { return false }
    }
    const steps = await schedule(proof, fits)
    const entry = { proof, steps }
    schedules.set(root, entry)
    return entry
  }

  /** One worker step for a draw: decide, build, and (when wired) execute. */
  async function runStep(drawId, nowMs) {
    const s = await reader.drawState(drawId)
    const d = decide(ctx, s, nowMs)
    if (d.job === "begin") {
      const root = P.transcriptOf(ctx, s.node)
      const proof = prove(root)
      const anchorMesh = (await wallet.utxos()).find(u => u.output.amount.length === 1 && BigInt(u.output.amount[0].quantity) >= A.PRESET.verifyDeposit + 3_000_000n)
      if (!anchorMesh) return { ...d, job: "blocked", reason: "worker wallet cannot fund the verification deposit" }
      const anchor = classify(anchorMesh, ctx)
      d.plan = P.begin(ctx, { pot: s.pot, node: s.node, anchor, proof: beginFields(proof), nowMs })
    } else if (d.job === "progress") {
      const { steps } = await scheduleFor(s, d.verify, nowMs)
      const current = d.verify.datum.phase
      const { proof } = schedules.get(d.verify.datum.root)
      const k = steps.findIndex(c => samePhase(startPhase(proof, c), current))
      if (k < 0) return { ...d, job: "blocked", reason: "checkpoint is off this worker's schedule (another worker chose other steps)", phase: current }
      const c = steps[k]
      d.plan = P.progress(ctx, { verify: d.verify, pot: s.pot, step: c, next: { ...d.verify.datum, phase: c.next }, nowMs })
      d.step = { index: k, of: steps.length }
    }
    if (!d.plan) return d
    const r = await build(d.plan)
    if (d.job === "progress" && !fitsOf(r)) return { ...d, job: "blocked", reason: "checkpoint exceeds the guard" }
    const out = { ...d, fee: r.built.fee, units: { mem: r.mem, steps: r.steps }, bytes: r.built.tx.length / 2 }
    if (execute) out.txHash = await execute(r.built)
    return out
  }

  return { runStep, decide: (s, nowMs) => decide(ctx, s, nowMs), ctx }
}
