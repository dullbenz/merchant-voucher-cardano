// Permissionless SealDraw V3 worker. Every call recomputes from chain state,
// so a crash or a competing worker never leaves it in a wrong state: the next
// step is whatever the chain now allows. It fills waiting orders, adds one
// random nonce of its own to each sold draw's transcript while the seal
// window is open, freezes the transcript, proves (chiavdf, in the background:
// prover.mjs), verifies in checkpoints, settles and sweeps. It never creates a
// draw, places an order or signs for a buyer or creator: refunds, claims and
// reclaims are reported as pending for their owners. It pays its own fees and
// the verification deposit (returned at settle or discard).
//
// Injected: reader (adapters/chain-reader.mjs), meshBuilder, evaluate
// (common.mjs contract, with extra UTxOs for hypothetical checkpoint inputs),
// wallet { address: bech32, utxos(): Mesh UTxOs, reserved? }, execute(built,
// plan) -> { kind: "accepted" | "rejected" | "unknown", txHash, reason? }
// (signs with the worker key and submits; a bare txHash string counts as
// accepted; absent in tests), prover (prover.mjs createProver; or `prove`, a
// synchronous root -> proof function for tests), contributed(drawId) (whether
// this worker already contributed, from its durable ledger), nonce() (32
// random bytes, hex).
//
// Verification resumes from the LIVE checkpoint (chain/resume.mjs): another
// worker may have used other step sizes. Delivery: after a submission the
// worker builds nothing more for that draw until the hash is reconciled. An
// explicit ledger reject stops the worker for the draw; an unknown delivery
// stops new work and keeps tracking the original hash. "confirmed" needs
// inclusion at depth >= 3, a valid contract and outputs equal to the plan;
// time alone never confirms.
import { randomBytes } from "node:crypto"
import { serializeData } from "@meshsdk/core"
import * as A from "../chain/abi.mjs"
import * as P from "../chain/plans.mjs"
import { prove as offlineProve, expPhase, beginFields } from "../chain/steps.mjs"
import { nextStep, OffCanonical, NoFeasibleStep, EvaluationBudget, DEFAULT_MAX_EVALUATIONS } from "../chain/resume.mjs"
import { slots } from "../chain/mesh.mjs"
import { toBech32, parseAddress } from "../chain/decode.mjs"
import { BudgetExceeded, buildEvaluated, checkedManifest, classify, withinWindow } from "../adapters/common.mjs"
import { syncProver } from "./prover.mjs"

/**
 * The guard for one checkpoint transaction: with the 4% margin it stays
 * within the project ceiling (mesh.mjs PROVISIONAL_UNITS). Never loosened.
 */
export const GUARD = Object.freeze({ mem: 7_900_000, cpu: 4_800_000_000, bytes: 15_400 })
const WITNESS_BYTES = 104
export const CONFIRMATION_DEPTH = 3

/**
 * Network-fee cap of one worker transaction. The largest is a checkpoint at
 * the guard, priced with mainnet's (and Preprod's) current parameters:
 *   size      44 x 15,400 B + 155,381                      =   832,981
 *   scripts   referenced draw (14,726 B) + verifier (5,954 B) = 20,680 B,
 *             below the 25,600 B tier, x 15 lovelace/B      =   310,200
 *   memory    8,250,000 declared (guard x 1.04) x 0.0577    =   476,025
 *   steps     5,000,000,000 declared x 0.0000721            =   360,500
 *                                                            ≈ 1.98 ADA
 * 2.5 ADA leaves about 26% for parameter changes. Every other worker
 * transaction (fill, merge, count, begin, settle, sweep, close, discard) is smaller.
 */
export const WORKER_FEE_CAP = 2_500_000n
/** A contribution spends only the node: a small transaction. */
export const CONTRIBUTE_FEE_CAP = 1_500_000n
/** Contribute only with at least this long left in the seal window, so the transaction can still land. */
export const CONTRIBUTE_HEADROOM_MS = 60_000n
/** Funds for one verification: the 12 ADA deposit plus fees for a typical ~25-30 checkpoints. */
export const WORKER_MIN_FUNDS = A.PRESET.verifyDeposit + 40_000_000n

/**
 * Pure decision from a draw state at `nowMs`. Returns { job, reason, plan?,
 * nextEligibleMs? }; jobs needing the prover or the schedule return
 * { job: "begin" | "progress", ... } without a plan (runStep builds it).
 * `rewardee` ({ key, stake }) receives the split reward of a splitting fill;
 * without it the worker never splits. `batch` caps merge, sweep and close.
 */
export function decide(ctx, s, nowMs, { contributed = false, rewardee = null, batch = P.BATCH } = {}) {
  const now = BigInt(nowMs)
  if (!s.pot) return { job: "none", reason: "no live pot" }
  const pot = s.pot.datum, t = pot.terms
  const stale = s.verifies.filter(v => now >= t.refundAt || pot.status.kind !== "open")
  if (stale.length) return { job: "discard", reason: "verification can no longer finish", plan: P.discard(ctx, { verify: stale[0], pot: s.pot, nowMs }) }

  if (pot.status.kind === "settled") return { job: "claim_pending", reason: "the winning receipt's holder signs the claim" }
  if (pot.status.kind === "claimed") {
    if (s.nodes.length) {
      const nodes = s.nodes.slice(0, batch.sweep)
      return { job: "sweep", reason: "pay the shards' ticket money to the winner", batchOf: s.nodes, plan: P.sweep(ctx, { pot: s.pot, nodes }) }
    }
    return { job: "reclaim_pending", reason: "the creator may reclaim the pot deposit; losing receipts may be burned" }
  }

  // Open pot.
  if (pot.nodes != null && Number(pot.closed) === Number(pot.nodes)) return { job: "reclaim_pending", reason: "closed after timeout; the creator may reclaim seed and deposit" }
  if (!s.node) return { job: "none", reason: "node 1 not live" }
  const sold = s.nodes.reduce((a, u) => a + u.datum.sold, 0)
  if (now < t.close) {
    const orders = s.orders.filter(o => o.lovelace === A.orderLovelace(t.price) && Object.keys(o.assets).length === 0 &&
      o.datum?.drawId === t.drawId && o.datum.owner?.key && o.datum.holder?.key)
    const node = P.fillTarget(s)
    if (orders.length && node) {
      // The service passes one confirmed order and the draw's demand.
      const split = rewardee != null && P.shouldSplit(s, node, s.waiting ?? orders.length)
      return {
        job: "fill", reason: split ? "fill a waiting order and split its shard" : "fill a waiting order",
        plan: P.fill(ctx, { node, order: orders[0], nowMs, rewardee: split ? rewardee : null }),
      }
    }
    return { job: "wait", reason: "sale open", nextEligibleMs: t.close }
  }
  if (now < t.sealEnd) {
    // One nonce of the worker's own per sold draw: the transcript then has
    // an entry nobody else knew before close.
    if (!contributed && sold > 0 && s.node.datum.frozen == null && BigInt(t.sealEnd) - now >= CONTRIBUTE_HEADROOM_MS)
      return { job: "contribute", reason: "add the worker's nonce to the transcript" }
    return { job: "wait", reason: "seal window open (anyone may contribute)", nextEligibleMs: t.sealEnd }
  }
  // From seal end: freeze the tree bottom-up (the refund path needs it too).
  const ready = P.mergeable(s)
  if (now >= t.refundAt) {
    if (ready.length) return { job: "merge", reason: "freeze the tree for the refund path", batchOf: ready, plan: P.merge(ctx, { nodes: ready.slice(0, batch.merge), byH: s.byH, nowMs }) }
    if (pot.nodes == null) return { job: "count", reason: "record the tree's node count", plan: P.count(ctx, { pot: s.pot, node: s.node }) }
    const done = P.closable(s)
    if (done.length) return { job: "close", reason: "return refunded shards' deposits", batchOf: done, plan: P.close(ctx, { pot: s.pot, nodes: done.slice(0, batch.close), nowMs }) }
    const left = s.nodes.reduce((a, u) => a + u.datum.sold - u.datum.refunded, 0)
    return { job: "refunds_pending", reason: `${left} receipt(s) to refund; each holder signs`, nextEligibleMs: null }
  }
  if (sold === 0) return { job: "wait", reason: "no tickets: timeout path only", nextEligibleMs: t.refundAt }
  if (ready.length) return { job: "merge", reason: "freeze the transcript", batchOf: ready, plan: P.merge(ctx, { nodes: ready.slice(0, batch.merge), byH: s.byH, nowMs }) }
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
  const net = A.networkOf(plan.network)
  return plan.outputs.every((o, i) => {
    const got = outputs.find(x => x.index === i)
    if (!got || got.address !== toBech32(o.address, net)) return false
    const want = new Map([["lovelace", String(o.lovelace)], ...Object.entries(o.assets).map(([u, q]) => [u, String(q)])])
    const have = new Map(got.amount.map(a => [a.unit, String(a.quantity)]))
    if (want.size !== have.size || [...want].some(([u, q]) => have.get(u) !== q)) return false
    return o.datum ? got.inlineDatum === serializeData(o.datum) : !got.inlineDatum
  })
}

/**
 * The transcript root the tree will have once frozen. After seal end nothing
 * can change any node's accumulator, count or contributions, so the root is
 * fixed before the merges land and proving can start right away.
 */
export function rootAfterSeal(ctx, s) {
  return P.plannedRoot(ctx, s).root
}

const iso = ms => new Date(Number(ms)).toISOString()

export function createWorker({
  reader, meshBuilder, evaluate, wallet, execute = null, prover = null, prove = null, guard = GUARD,
  maxEvaluations = DEFAULT_MAX_EVALUATIONS, split, window, contributed = () => false, nonce = () => randomBytes(32).toString("hex"),
  batch = P.BATCH,
}) {
  const { ctx } = checkedManifest(reader.manifest)
  const net = ctx.network
  // The split reward goes to the worker's own key address.
  const own = parseAddress(wallet.address)
  const rewardee = own.key && !own.script && !own.unsupported ? own : null
  // Production passes the background prover; tests a synchronous function.
  const proofs = prover ?? syncProver(prove ?? ((root, iterations) => offlineProve(root, iterations)))
  const pending = new Map() // drawId -> { txHash, plan, validUntil, inputs, delivery }
  const halted = new Map() // drawId -> reason (explicit reject or failed script)
  const proving = new Map() // drawId -> root, for draws whose proof this worker started
  const mine = new Set() // draws this process contributed to (the caller's ledger persists them)

  const payer = async () => ({ changeAddress: wallet.address, utxos: await wallet.utxos(), reserved: wallet.reserved })
  const fitsOf = r => r.mem <= guard.mem && r.steps <= guard.cpu && r.built.tx.length / 2 + WITNESS_BYTES <= guard.bytes
  const fit = plan => (window ? withinWindow(plan, window, net) : plan)

  async function build(plan, extraUtxos = [], rebuild = true) {
    return buildEvaluated({ meshBuilder, evaluate, plan, scripts: await reader.scripts(), net, payer: await payer(), extraUtxos, rebuild })
  }

  /** The proof for a draw, or a result explaining why it is not there yet. */
  function proofOf(drawId, root, t, nowMs) {
    proving.set(drawId, root)
    const st = proofs.ensure(root, t.iterations, Number(t.refundAt))
    if (st.state === "ready") return { proof: st.proof }
    const left = `settlement deadline ${iso(t.refundAt)}`
    if (st.state === "failed")
      return { result: { job: "blocked", reason: `prover failed (${st.reason}); unless another worker settles by the ${left}, the draw refunds` } }
    const since = st.sinceMs ? ` for ${Math.round((Number(nowMs) - st.sinceMs) / 60_000)} min` : ""
    return { result: { job: "proving", reason: `proof ${st.state}${since}; ${left}` } }
  }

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
    const validUntil = String(slots(d.plan.validity, net).invalidHereafter ?? "")
    const inputs = d.plan.spends.map(sp => sp.utxo.ref.txHash + "#" + sp.utxo.ref.outputIndex)
    if (outcome.kind === "rejected") {
      halted.set(drawId, "explicit ledger reject: " + (outcome.reason ?? "rejected"))
      return { ...out, job: "halted", status: "rejected", reason: halted.get(drawId) }
    }
    if (!outcome.txHash) throw Error("execute returned no transaction hash")
    // A contribution sent once is never repeated, whatever its delivery.
    if (d.plan.action === "contribute") mine.add(drawId)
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
    const d = decide(ctx, s, nowMs, { contributed: mine.has(drawId) || contributed(drawId), rewardee, batch })
    // The full list a batch was cut from, kept out of the reported result.
    const batchOf = d.batchOf
    delete d.batchOf
    const t = s.pot?.datum.terms
    if (d.job === "contribute") {
      d.plan = P.contribute(ctx, { node: s.node, nonce: nonce(), nowMs })
    } else if (d.job === "merge" && BigInt(nowMs) < BigInt(t.refundAt) && s.nodes.some(u => u.datum.sold > 0)) {
      // The root is fixed from seal end: start proving while the merges land.
      proofOf(drawId, rootAfterSeal(ctx, s), t, nowMs)
    } else if (d.job === "begin") {
      const { root } = P.transcriptOf(ctx, s.node)
      const { proof, result } = proofOf(drawId, root, t, nowMs)
      if (result) return { ...d, ...result }
      const anchorMesh = (await wallet.utxos()).find(u => u.output.amount.length === 1 && BigInt(u.output.amount[0].quantity) >= A.PRESET.verifyDeposit + 3_000_000n)
      if (!anchorMesh) return { ...d, job: "blocked", reason: "worker wallet cannot fund the verification deposit" }
      const anchor = classify(anchorMesh, ctx)
      d.plan = P.begin(ctx, { pot: s.pot, node: s.node, anchor, proof: beginFields(proof), nowMs })
    } else if (d.job === "progress") {
      // Resume from the live, authenticated checkpoint, whoever wrote it.
      const verify = d.verify
      const { proof, result } = proofOf(drawId, verify.datum.root, t, nowMs)
      if (result) return { ...d, ...result }
      const fits = async c => {
        const plan = P.progress(ctx, { verify, pot: s.pot, step: c, next: { ...verify.datum, phase: c.next }, nowMs })
        return fitsOf(await build(fit(plan), [], false))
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
    } else if (proving.has(drawId) && t && BigInt(nowMs) >= BigInt(t.refundAt) && s.pot.datum.status.kind === "open") {
      // The contract's timeout path: say plainly that this draw was not settled in time.
      d.missed = { root: proving.get(drawId), deadline: iso(t.refundAt) }
      d.reason = `not settled before ${iso(t.refundAt)}; the draw refunds. ` + d.reason
    }
    if (!d.plan) return d
    d.plan = fit(d.plan)
    let r
    for (;;) {
      try { r = await build(d.plan); if (d.job === "progress" || !batchOf || fitsOf(r)) break }
      catch (e) { if (!(e instanceof BudgetExceeded)) throw e; if (!batchOf || d.plan.nodes.length <= 1) return { ...d, job: "blocked", reason: e.message, error: e } }
      // A batch that does not fit is halved and rebuilt.
      if (d.plan.nodes.length <= 1) return { ...d, job: "blocked", reason: d.job + " of one node exceeds the guard" }
      d.plan = fit(rebatch(d.job, s, batchOf.slice(0, d.plan.nodes.length >> 1), nowMs))
    }
    if (d.job === "progress" && !fitsOf(r)) return { ...d, job: "blocked", reason: "checkpoint exceeds the guard" }
    const out = { ...d, fee: r.built.fee, units: { mem: r.mem, steps: r.steps }, bytes: r.built.tx.length / 2 }
    if (!execute) return out
    return submit(drawId, d, r, out)
  }

  function rebatch(job, s, nodes, nowMs) {
    if (job === "merge") return P.merge(ctx, { nodes, byH: s.byH, nowMs })
    if (job === "sweep") return P.sweep(ctx, { pot: s.pot, nodes })
    return P.close(ctx, { pot: s.pot, nodes, nowMs })
  }

  return {
    runStep,
    decide: (s, nowMs) => decide(ctx, s, nowMs, { rewardee, batch }),
    ctx,
    pending: () => new Map(pending),
    stop: () => proofs.stop?.(),
  }
}
