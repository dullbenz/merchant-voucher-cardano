// Permissionless SealDraw worker (TEST-ADA, Preprod only). Every call
// recomputes from chain state, so a crash or a competing worker never leaves
// it in a wrong state: the next step is whatever the chain now allows.
// It never contributes (contribution is optional for everyone) and never
// signs for a buyer or creator: refunds, claims and reclaims are reported as
// pending for their owners. It pays its own fees and the verification
// deposit (returned at settle or discard) from its own disposable wallet.
//
// Injected: reader (adapters/chain-reader.mjs), meshBuilder, evaluate
// (common.mjs contract, with extra UTxOs for hypothetical checkpoint inputs),
// wallet { address: bech32, utxos(): Mesh UTxOs }, execute(built) ->
// { kind: "accepted" | "rejected" | "unknown", txHash, reason? } (signs with the
// worker key and submits; a bare txHash string counts as accepted; absent in
// tests), prove (offline).
//
// Verification resumes from the LIVE checkpoint (chain/resume.mjs): another
// worker may have used other step sizes. Delivery: after a submission the
// worker builds nothing more for that draw until the hash is reconciled. An
// explicit ledger reject stops the worker for the draw; an unknown delivery
// stops new work and keeps tracking the original hash. "confirmed" needs
// inclusion at depth >= 3, a valid contract and outputs equal to the plan;
// time alone never confirms.
import { serializeData } from "@meshsdk/core"
import * as A from "../chain/abi.mjs"
import * as P from "../chain/plans.mjs"
import { prove as offlineProve, expPhase, beginFields } from "../chain/steps.mjs"
import { nextStep, OffCanonical, NoFeasibleStep, EvaluationBudget, DEFAULT_MAX_EVALUATIONS } from "../chain/resume.mjs"
import { slots } from "../chain/mesh.mjs"
import { toBech32 } from "../chain/decode.mjs"
import { BudgetExceeded, buildEvaluated, checkedManifest, classify, withinWindow } from "../adapters/common.mjs"

/** The LotBill guard for one checkpoint transaction. Never loosened. */
export const GUARD = Object.freeze({ mem: 4_720_000, cpu: 2_820_000_000, bytes: 15_400 })
const WITNESS_BYTES = 104
export const CONFIRMATION_DEPTH = 3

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
    // The draw's own capacity: 8 in the pilot, the creator's choice in V2.
    if (order && BigInt(n.sold) < BigInt(t.maxIssued)) return { job: "fill", reason: "fill a waiting order", plan: P.fill(ctx, { node: s.node, order, nowMs }) }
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

/** Do a transaction's actual outputs equal the plan's, index for index? */
export function effectsMatch(plan, outputs) {
  if (!Array.isArray(outputs)) return false
  return plan.outputs.every((o, i) => {
    const got = outputs.find(x => x.index === i)
    if (!got || got.address !== toBech32(o.address)) return false
    const want = new Map([["lovelace", String(o.lovelace)], ...Object.entries(o.assets).map(([u, q]) => [u, String(q)])])
    const have = new Map(got.amount.map(a => [a.unit, String(a.quantity)]))
    if (want.size !== have.size || [...want].some(([u, q]) => have.get(u) !== q)) return false
    return o.datum ? got.inlineDatum === serializeData(o.datum) : !got.inlineDatum
  })
}

export function createWorker({ reader, meshBuilder, evaluate, wallet, execute = null, prove = offlineProve, guard = GUARD, maxEvaluations = DEFAULT_MAX_EVALUATIONS, split, window }) {
  const { ctx } = checkedManifest(reader.manifest)
  const proofs = new Map() // root -> proof (deterministic; a cache)
  const pending = new Map() // drawId -> { txHash, plan, validUntil, inputs, delivery }
  const halted = new Map() // drawId -> reason (explicit reject or failed script)

  const payer = async () => ({ changeAddress: wallet.address, utxos: await wallet.utxos(), reserved: wallet.reserved })
  const fitsOf = r => r.mem <= guard.mem && r.steps <= guard.cpu && r.built.tx.length / 2 + WITNESS_BYTES <= guard.bytes

  async function build(plan, extraUtxos = [], rebuild = true) {
    return buildEvaluated({ meshBuilder, evaluate, plan, scripts: await reader.scripts(), payer: await payer(), extraUtxos, rebuild })
  }
  const proofFor = root => { if (!proofs.has(root)) proofs.set(root, prove(root)); return proofs.get(root) }

  /** Reconciles the draw's pending transaction; returns a result to report, or null when clear. */
  async function track(drawId) {
    const p = pending.get(drawId)
    if (!p) return null
    const base = { txHash: p.txHash, action: p.plan.action }
    const obs = await reader.txStatus(p.txHash, { validUntil: p.validUntil, inputs: p.inputs })
    if (obs.kind === "included") {
      if (!obs.validContract) {
        pending.delete(drawId)
        halted.set(drawId, "script failed on chain (collateral may be consumed)")
        return { ...base, job: "halted", status: "failed", reason: halted.get(drawId) }
      }
      if (obs.depth < CONFIRMATION_DEPTH) return { ...base, job: "await_confirmation", status: "included", depth: obs.depth }
      const outputs = reader.txOutputs ? await reader.txOutputs(p.txHash) : null
      if (!effectsMatch(p.plan, outputs)) return { ...base, job: "await_confirmation", status: "included", depth: obs.depth, reason: "effects not verified" }
      pending.delete(drawId)
      return { ...base, job: "confirmed", status: "confirmed", depth: obs.depth }
    }
    if (obs.kind === "not_seen") {
      const tip = BigInt(obs.tipSlot)
      const expired = tip >= BigInt(p.validUntil) && obs.secondSource?.inputs === "all_unspent" && obs.secondSource.seenOriginal === false
      if (expired) { pending.delete(drawId); return { ...base, job: "expired", status: "expired", reason: "validity passed; inputs unspent in a second source" } }
      return { ...base, job: p.delivery === "unknown" ? "stopped" : "await_inclusion", status: p.delivery === "unknown" ? "unknown" : "submitted", reason: p.delivery === "unknown" ? "delivery unknown; tracking the original hash" : undefined }
    }
    return { ...base, job: "await_inclusion", status: p.delivery === "unknown" ? "unknown" : "submitted", reason: obs.reason }
  }

  async function submit(drawId, d, r, out) {
    const res = await execute(r.built, d.plan)
    const outcome = typeof res === "string" ? { kind: "accepted", txHash: res } : res
    const validUntil = String(slots(d.plan.validity).invalidHereafter ?? "")
    const inputs = d.plan.spends.map(sp => sp.utxo.ref.txHash + "#" + sp.utxo.ref.outputIndex)
    if (outcome.kind === "rejected") {
      halted.set(drawId, "explicit ledger reject: " + (outcome.reason ?? "rejected"))
      return { ...out, job: "halted", status: "rejected", reason: halted.get(drawId) }
    }
    if (!outcome.txHash) throw Error("execute returned no transaction hash")
    pending.set(drawId, { txHash: outcome.txHash, plan: d.plan, validUntil, inputs, delivery: outcome.kind === "accepted" ? "accepted" : "unknown" })
    if (outcome.kind === "accepted") return { ...out, txHash: outcome.txHash, status: "submitted" }
    return { ...out, job: "stopped", txHash: outcome.txHash, status: "unknown", reason: "delivery unknown; no new work until the original hash is reconciled" }
  }

  /** One worker step for a draw: reconcile, decide, build, and (when wired) execute. */
  async function runStep(drawId, nowMs) {
    if (halted.has(drawId)) return { job: "halted", reason: halted.get(drawId) }
    const tracked = await track(drawId)
    if (tracked) return tracked
    const s = await reader.drawState(drawId)
    const d = decide(ctx, s, nowMs)
    if (d.job === "begin") {
      const root = P.transcriptOf(ctx, s.node)
      const proof = proofFor(root)
      const anchorMesh = (await wallet.utxos()).find(u => u.output.amount.length === 1 && BigInt(u.output.amount[0].quantity) >= A.PRESET.verifyDeposit + 3_000_000n)
      if (!anchorMesh) return { ...d, job: "blocked", reason: "worker wallet cannot fund the verification deposit" }
      const anchor = classify(anchorMesh, ctx)
      d.plan = P.begin(ctx, { pot: s.pot, node: s.node, anchor, proof: beginFields(proof), nowMs })
    } else if (d.job === "progress") {
      // Resume from the live, authenticated checkpoint, whoever wrote it.
      const verify = d.verify
      const proof = proofFor(verify.datum.root)
      const fits = async c => {
        const plan = P.progress(ctx, { verify, pot: s.pot, step: c, next: { ...verify.datum, phase: c.next }, nowMs })
        return fitsOf(await build(window ? withinWindow(plan, window) : plan, [], false))
      }
      let found
      try {
        found = await nextStep(proof, verify.datum.phase, fits, { maxEvaluations, ...(split && { split }) })
      } catch (e) {
        if (e instanceof OffCanonical || e instanceof NoFeasibleStep || e instanceof EvaluationBudget) return { ...d, job: "blocked", reason: e.message, error: e, phase: verify.datum.phase }
        return { ...d, job: "stopped", reason: "evaluation refused the checkpoint: " + (e?.message ?? "unknown"), error: e }
      }
      const c = found.candidate
      d.plan = P.progress(ctx, { verify, pot: s.pot, step: c, next: { ...verify.datum, phase: c.next }, nowMs })
      d.step = { from: verify.datum.phase.kind, n: c.n, hints: c.kind === "exp" ? c.hints[0].length : c.hints.length, evaluations: found.evaluations }
    }
    if (!d.plan) return d
    if (window) d.plan = withinWindow(d.plan, window)
    let r
    try { r = await build(d.plan) }
    catch (e) {
      if (e instanceof BudgetExceeded) return { ...d, job: "blocked", reason: e.message, error: e }
      throw e
    }
    if (d.job === "progress" && !fitsOf(r)) return { ...d, job: "blocked", reason: "checkpoint exceeds the guard" }
    const out = { ...d, fee: r.built.fee, units: { mem: r.mem, steps: r.steps }, bytes: r.built.tx.length / 2 }
    if (!execute) return out
    return submit(drawId, d, r, out)
  }

  return { runStep, decide: (s, nowMs) => decide(ctx, s, nowMs), ctx, pending: () => new Map(pending) }
}
