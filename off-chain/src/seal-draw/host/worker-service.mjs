// SealDraw operator worker for one pinned V3 release, on the network its
// deployment record names. No HTTP port and no wallet RPC. One outstanding
// transaction and one durable fee ledger per release. It spends whatever
// confirmed plain ADA its address holds (no seed or amount to configure) and
// keeps a 5 ADA collateral, splitting one off its funds when there is none.
//
// It fills confirmed orders, adds its own nonce to each sold draw while the
// seal is open, freezes the transcript, proves in the background (chiavdf,
// worker/prover.mjs), verifies in checkpoints, settles and sweeps. It never
// creates a draw, places an order, or signs for a buyer or creator.
//
// Run from off-chain:
//   node --import tsx src/seal-draw/host/worker-service.mjs [observe|run]
// Environment:
//   SD_PROVIDER             owner-only provider env (CARDANO_NETWORK, DEMETER_API_KEY)
//   SD_MANIFEST, SD_PIN     the deployment record and its public manifest digest
//   SD_STATE                owner-only state directory (ledger, locks, proofs)
//   SD_WORKER_ADDRESS       the worker's key address (any funded key; not the bootstrap or reference key)
//   SD_WORKER_MNEMONIC_FILE owner-only signing key (run only; never in observe)
//   SD_WORKER_HEARTBEAT     absolute heartbeat path the service reads (run)
//   SD_PROVER_PYTHON        Python with chiavdf; SD_PROVER_CONCURRENCY (default 1)
//   SD_WORKER_LOCKS, SD_PEER_WORKER_ADDRESSES (optional, several workers per host)
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { resolve, join } from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout as wait } from "node:timers/promises"
import { serializeData } from "@meshsdk/core"
import { resolveTxHash } from "@meshsdk/core-cst"
import { classify } from "../adapters/common.mjs"
import { orderLovelace, orderData } from "../chain/abi.mjs"
import { drawState, toBech32 } from "../chain/decode.mjs"
import { transcriptOf } from "../chain/plans.mjs"
import { keyOf } from "../chain/manifest.mjs"
import { createWorker, decide, rootAfterSeal, WORKER_MIN_FUNDS } from "../worker/worker.mjs"
import { createProver } from "../worker/prover.mjs"
import { ownerOnly } from "./connect.mjs"
import { logWorkerError } from "./worker-log.mjs"
import { PRESET } from "../chain/abi.mjs"
import { connectRuntime, requireCheck as check, submitTransport, verifyTip, workerAddress, DEPTH } from "./runtime.mjs"
import {
  confirmedWorkerOutputs, selectWorkerInputs, guardedExecutor, guardedCollateralSplit, buildCollateralSplit,
  collateralSource, spendable, save, follow, feeCapOf, WORKER_ACTIONS,
} from "./worker-funds.mjs"
import { heartbeatRecord } from "./worker-health.mjs"

const settlement = WORKER_ACTIONS.settle
// "collateral" is the worker's own split, not tied to a draw.
const permitted = new Set([...Object.values(WORKER_ACTIONS).flat(), "collateral"])
const hash32 = /^[a-f0-9]{64}$/
const drawIdRe = /^[a-f0-9]{48}$/

/** Observe (read-only, no key) or run (signs and submits). */
export function workerMode(env, mode = "observe") {
  check(!env.SEALDRAW_ROUTE_FILE, "worker scope")
  check(["observe", "run"].includes(mode), "worker mode")
  check(hash32.test(env.SD_PIN ?? ""), "pin")
  if (mode === "observe") {
    check(!env.SD_WORKER_MNEMONIC_FILE, "no key in observe")
    return { active: false, pin: env.SD_PIN }
  }
  check(env.SD_WORKER_MNEMONIC_FILE, "signing key file")
  check(String(env.SD_WORKER_HEARTBEAT ?? "").startsWith("/"), "heartbeat path")
  return { active: true, pin: env.SD_PIN }
}

/**
 * Lock files: one per release in the state directory and, with
 * SD_WORKER_LOCKS (a directory shared by every worker on the host), one per
 * payment key, so two processes with the same key (and so the same inputs
 * and collateral) are impossible.
 */
export function lockPaths(env, pin, address, state, net) {
  const own = join(state, "worker-" + pin.slice(0, 16) + ".lock")
  const dir = env.SD_WORKER_LOCKS
  if (dir === undefined || dir === "") return [own]
  check(dir.startsWith("/"), "worker locks directory")
  return [own, join(dir, "key-" + keyOf(address, "worker address", net) + ".lock")]
}

/** Keys of other workers on this host (SD_PEER_WORKER_ADDRESSES): never this worker's, never repeated. */
export function peerKeys(env, address, net) {
  const own = keyOf(address, "worker address", net)
  const list = String(env.SD_PEER_WORKER_ADDRESSES ?? "").split(",").map(s => s.trim()).filter(Boolean)
  const keys = list.map(a => keyOf(a, "peer worker address", net))
  check(!keys.includes(own), "worker key shared with another worker")
  check(new Set(keys).size === keys.length, "peer workers repeated")
  return keys
}

/**
 * Checks the durable ledger: known actions, distinct hashes over the exact
 * unsigned bodies, every fee under its cap, only the last entry unresolved,
 * at most one contribution per draw. Returns the draws contributed to, the
 * open verification deposits and the fee total.
 */
export function inspectLedger(records) {
  check(Array.isArray(records), "worker records")
  const seen = new Set(), contributions = new Set(), deposits = new Set()
  let total = 0n
  for (const [i, r] of records.entries()) {
    check((r.job === "collateral" ? r.id === null : drawIdRe.test(r.id)) && permitted.has(r.job) && hash32.test(r.hash) &&
      !seen.has(r.hash) && resolveTxHash(r.unsigned) === r.hash, "ledger")
    check(r.confirmed ? r.confirmed.depth >= DEPTH : i === records.length - 1, "unresolved earlier hash")
    const fee = BigInt(r.fee)
    check(fee > 0n && fee <= feeCapOf(r.job), "fee")
    total += fee
    if (r.job === "contribute") {
      check(!contributions.has(r.id), "repeated contribution")
      contributions.add(r.id)
    }
    if (r.job === "begin") deposits.add(r.id)
    if (r.confirmed && ["settle", "discard"].includes(r.job)) deposits.delete(r.id)
    seen.add(r.hash)
  }
  return { contributions, deposits, total }
}

/**
 * A real, successful, DEPTH-deep order for the draw's price, paid from key
 * inputs none of which belong to an operator. A loose datum at the script
 * address alone is not enough; a wallet may pay from another of its addresses.
 */
export async function confirmedOrder(runtime, block, order, price, excluded) {
  const { provider, manifest, net } = runtime
  const { txHash, outputIndex } = order.ref
  const lovelace = orderLovelace(price)
  if (!hash32.test(txHash) || order.lovelace !== lovelace || Object.keys(order.assets).length ||
      !order.datum.owner?.key || !order.datum.holder?.key || excluded.has(order.datum.owner.key) ||
      toBech32(order.datum.owner, net) !== toBech32(order.datum.holder, net)) return false
  const tx = await provider.get("txs/" + txHash)
  if (tx?.hash !== txHash || tx.valid_contract !== true || !Number.isSafeInteger(tx.block_height) ||
      tx.block_height < 1 || block.height - tx.block_height < DEPTH - 1) return false
  const u = await provider.get("txs/" + txHash + "/utxos")
  const outputs = u?.outputs?.filter(o => o.output_index === outputIndex)
  const output = outputs?.[0]
  const payers = u?.inputs?.filter(i => !i.reference && !i.collateral)
  if (!payers?.length || outputs?.length !== 1 || output.address !== manifest.drawAddress ||
      output.consumed_by_tx !== null || output.collateral || output.reference_script_hash ||
      output.inline_datum !== serializeData(orderData(order.datum)) || output.amount?.length !== 1 ||
      output.amount[0].unit !== "lovelace" || output.amount[0].quantity !== String(lovelace)) return false
  try { return payers.every(i => !excluded.has(keyOf(i.address, "order payment", net))) }
  catch { return false }
}

/** Every UTxO at the draw address, page by page. A never-used address is empty only while the authentic factory is live. */
export async function scan(runtime) {
  const { manifest, provider } = runtime
  const address = manifest.drawAddress
  const all = []
  for (let page = 1; page <= 32; page++) {
    let rows
    try { rows = await provider.get("addresses/" + address + "/utxos?count=100&page=" + page) }
    catch (error) {
      if (page === 1 && (error.status === 404 || /\b404\b/.test(error.message)) && await runtime.chain.deployment()) return []
      throw error
    }
    check(Array.isArray(rows) && rows.length <= 100, "incomplete scan")
    for (const row of rows) {
      if (row.address !== address || row.reference_script_hash || !hash32.test(row.tx_hash)) continue
      all.push(await provider.toUTxO(row, row.tx_hash))
    }
    if (rows.length < 100) return all
  }
  throw Error("scan limit")
}

/**
 * The next task on one chain snapshot, or undefined. Priority: contributions
 * (the seal window is short), then fills, then settlement work by earliest
 * deadline. Proving starts here as soon as a draw's root is fixed; a draw
 * whose proof is not ready is skipped until it is. `notes` collects draws
 * waiting for their proof and draws that missed settlement.
 */
export async function choose(runtime, mesh, block, status, excluded, { prover, wall = Date.now(), notes = [] } = {}) {
  const ctx = runtime.chain.ctx
  const now = BigInt(block.time) * 1000n
  // Neither clock may have passed a deadline the plan assumes.
  const at = BigInt(wall) > now ? BigInt(wall) : now
  const all = []
  for (const u of mesh) {
    try { all.push(classify(u, ctx)) } catch { /* unrelated data */ }
  }
  const pots = all.filter(p => p.kind === "pot" && drawIdRe.test(p.datum.terms.drawId) && p.assets[ctx.policy + p.datum.terms.drawId] === 1n)
  check(new Set(pots.map(p => p.datum.terms.drawId)).size === pots.length, "draw count")
  const contribute = [], fills = [], later = []
  for (const p of pots) {
    const t = p.datum.terms, id = t.drawId
    const state = drawState(all, id, ctx.policy)
    const d = decide(ctx, state, at, { contributed: status.contributions.has(id) })
    if (d.job === "fill") {
      for (const order of state.orders) {
        if (await confirmedOrder(runtime, block, order, t.price, excluded)) { fills.push({ id, job: "fill", state: { ...state, orders: [order], waiting: state.orders.length }, due: t.close }); break }
      }
      continue
    }
    if (d.job === "contribute") { contribute.push({ id, job: "contribute", state, due: t.sealEnd }); continue }
    // A draw with tickets that reaches its count was not settled in time: it
    // refunds. Reported once, at the count; the housekeeping still runs.
    if (d.job === "count" && transcriptOf(ctx, state.node).total > 0) {
      notes.push({ event: "settlement_missed", drawId: id, deadline: new Date(Number(t.refundAt)).toISOString() })
    }
    if (!settlement.includes(d.job)) continue
    if (["merge", "begin", "progress"].includes(d.job) && prover) {
      if (d.job === "merge" && (at >= BigInt(t.refundAt) || state.nodes.every(u => u.datum.sold === 0))) { later.push({ id, job: d.job, state, due: t.refundAt }); continue }
      const root = d.job === "merge" ? rootAfterSeal(ctx, state) : d.job === "begin" ? transcriptOf(ctx, state.node).root : d.verify.datum.root
      const st = prover.ensure(root, t.iterations, Number(t.refundAt))
      if (d.job !== "merge" && st.state !== "ready") {
        notes.push({ event: st.state === "failed" ? "proof_failed" : "proving", drawId: id, state: st.state, deadline: new Date(Number(t.refundAt)).toISOString() })
        continue
      }
    }
    later.push({ id, job: d.job, state, due: t.refundAt })
  }
  const byDue = (a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : a.id.localeCompare(b.id))
  return [...contribute.sort(byDue), ...fills.sort(byDue), ...later.sort(byDue)][0]
}

export async function reconcile(chain, records, persist) {
  const r = records.at(-1)
  if (!r || r.confirmed) return true
  const obs = await chain.txStatus(r.hash, { unsignedTxCbor: r.unsigned })
  const result = follow(obs)
  check(result !== "halt", "invalid contract or effects")
  if (result !== "confirmed") return false
  r.confirmed = { depth: obs.depth, slot: obs.slot, block: obs.blockHash }
  persist(records)
  return true
}

/** Builds, checks and executes one chosen task through the worker, on that task's snapshot. */
export async function perform(runtime, task, block, wallet, execute, { prover, contributed = () => false } = {}) {
  const { chain, meshBuilder, evaluate } = runtime
  const now = BigInt(block.time) * 1000n
  const window = { lowerSlot: String(block.slot), upperSlotExclusive: String(block.slot + 180) }
  const worker = createWorker({
    reader: { ...chain, drawState: async id => { check(id === task.id, "draw"); return task.state } },
    meshBuilder, evaluate, wallet, window, contributed, ...(prover && { prover }),
    execute: (built, plan) => {
      check(plan.action === task.job, "plan changed")
      return execute(built, plan)
    },
  })
  const res = await worker.runStep(task.id, now)
  if (!res.txHash) throw new Error(res.reason ?? "job returned no transaction hash", { cause: res.error })
  return res
}

/**
 * Ready for new draws: a collateral and at least WORKER_MIN_FUNDS spendable,
 * enough for one whole verification. A readiness floor, never a cap: every
 * confirmed output at the address is used.
 */
export function fundedFor(wallet) {
  return !!wallet?.reserved && spendable(wallet) >= WORKER_MIN_FUNDS
}

/** Change the worker keeps above a job's cost, so the change output is valid. */
export const CHANGE_MARGIN = 2_000_000n
/** Whether the wallet can pay for this job: its fee cap, Begin's deposit and change. */
export function affordable(wallet, job) {
  return !!wallet?.reserved &&
    spendable(wallet) >= feeCapOf(job) + (job === "begin" ? PRESET.verifyDeposit : 0n) + CHANGE_MARGIN
}

export async function polling(tick, running, delay = wait) {
  while (running()) {
    const start = Date.now()
    await tick()
    if (running()) await delay(Math.max(0, 1000 - (Date.now() - start)))
  }
}

/**
 * Stages that only read the chain or the local ledger. A transient provider failure
 * (no HTTP response, network reset, 408/425/429, 5xx) in one of them is retried with
 * backoff instead of stopping the worker. Nothing is retried in `execute`: a failure
 * there may follow a submission, so it stays fatal and is reconciled on restart.
 */
export const READ_STAGES = Object.freeze(["read_tip", "scan", "reconcile", "choose", "select_inputs"])
export const backoffMs = n => Math.min(60_000, 2_000 * 2 ** Math.min(Math.max(0, n), 5))
export function retryingTick(tick, { context, onRetry, delay = wait }) {
  let failures = 0
  return async () => {
    try {
      await tick()
      failures = 0
    } catch (error) {
      if (!READ_STAGES.includes(context.stage) || error?.transient !== true) throw error
      onRetry(error, failures)
      await delay(backoffMs(failures))
      failures++
    }
  }
}

/** Prover concurrency from SD_PROVER_CONCURRENCY (default 1). */
export function proverConcurrency(env) {
  const v = env.SD_PROVER_CONCURRENCY
  if (v === undefined || v === "") return 1
  check(/^[1-9][0-9]?$/.test(v), "prover concurrency")
  return Number(v)
}

async function main(context) {
  process.umask(0o077)
  const env = process.env
  check(process.argv.length <= 3, "arguments")
  const { active, pin } = workerMode(env, process.argv[2])
  context.stage = "connect"
  const runtime = await connectRuntime({ envFile: env.SD_PROVIDER, manifestPath: env.SD_MANIFEST, digest: pin, blueprintPath: resolve("../blueprint/plutus.json") })
  const { provider, chain, manifest, net } = runtime
  const state = env.SD_STATE
  ownerOnly(state)
  check(lstatSync(state).isDirectory(), "state directory")
  const address = workerAddress(runtime, env.SD_WORKER_ADDRESS)
  const peers = peerKeys(env, env.SD_WORKER_ADDRESS, net)
  const locks = lockPaths(env, pin, env.SD_WORKER_ADDRESS, state, net), ledger = join(state, pin + "-worker.json")
  const held = []
  process.on("exit", () => { for (const l of held) unlinkSync(l) })
  for (const l of locks) {
    writeFileSync(l, String(process.pid), { flag: "wx", mode: 0o600 })
    held.push(l)
  }
  if (existsSync(ledger)) {
    ownerOnly(ledger)
    const f = lstatSync(ledger)
    check(f.isFile() && f.nlink === 1, "ledger file")
  }
  const records = existsSync(ledger) ? JSON.parse(readFileSync(ledger, "utf8")) : []
  inspectLedger(records)
  const excluded = new Set([...[address, manifest.referenceAddress, manifest.bootstrapAddress].map(a => keyOf(a, "role", net)), ...peers])
  const locked = [manifest.drawReferenceRef, manifest.verifierReferenceRef]
  const seen = new Map() // transactions already confirmed DEPTH deep
  const getWallet = async tipHeight => {
    const items = await provider.fetchAddressUTxOs(address)
    const confirmed = await confirmedWorkerOutputs(items, address, records, locked, provider, tipHeight, seen)
    const { funds, reserved } = selectWorkerInputs(items, address, locked, confirmed)
    return { address, funds, reserved, utxos: async () => funds }
  }
  const log = (event, data) => console.log(JSON.stringify({ event, ...data }))
  // Observe never proves: it acts on nothing and may run anywhere.
  const prover = active
    ? createProver({ dir: join(state, "proofs"), concurrency: proverConcurrency(env), log })
    : null
  const send = active ? submitTransport(env.SD_PROVIDER, net.name, (error, hash) =>
    logWorkerError("worker_submit_unknown", { ...context, hash }, error, env)) : null
  let running = true, lastBlock, lastBeat = 0
  const stop = () => { running = false }
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  // Readiness, not liveness: funded and stall state go into every heartbeat.
  let funded = false, followingSince = null, provingNow = 0
  const reported = new Set() // one log line per draw and event
  const beat = ready => {
    if (!active) return
    const path = env.SD_WORKER_HEARTBEAT
    const ms = Date.now()
    const pending = records.at(-1)?.confirmed ? null : records.at(-1)?.hash ?? null
    if (!pending) followingSince = null
    else followingSince ??= ms
    const record = heartbeatRecord({ pin, id: manifest.id, ms, running: ready, funded, following: pending, followingSince: pending ? followingSince : null, proving: provingNow })
    writeFileSync(path + ".tmp", JSON.stringify(record), { mode: 0o644 })
    chmodSync(path + ".tmp", 0o644)
    renameSync(path + ".tmp", path)
    lastBeat = ms
  }
  let failed = false
  try {
    // A transient read failure marks the worker not ready (Create closes) and retries.
    const onRetry = (error, n) => {
      logWorkerError("worker_provider_retry", { ...context, attempt: n + 1, retryMs: backoffMs(n) }, error, env)
      beat(false)
    }
    // Sleep in one-second slices so SIGTERM during a backoff stops within about a second.
    const backoff = async ms => { for (const end = Date.now() + ms; running && Date.now() < end;) await wait(Math.min(1000, end - Date.now())) }
    await polling(retryingTick(async () => {
      Object.assign(context, { stage: "read_tip", drawId: undefined, job: undefined, hash: undefined, block: undefined })
      const block = await provider.get("blocks/latest")
      verifyTip(block, net.name)
      check(hash32.test(block.hash) && Number.isSafeInteger(block.height) && block.height > 0, "block identity")
      if (lastBlock === block.hash) {
        if (Date.now() - lastBeat > 15000) beat(true)
        return
      }
      Object.assign(context, { stage: "scan", block: block.height })
      const mesh = await scan(runtime)
      Object.assign(context, { stage: "reconcile", hash: records.at(-1)?.hash })
      const clear = await reconcile(chain, records, items => save(ledger, items))
      if (!clear) {
        lastBlock = block.hash
        console.log(JSON.stringify({ following: records.at(-1).hash }))
        if (!active) stop()
        else beat(true)
        return
      }
      let wallet = null
      if (active) {
        context.stage = "select_inputs"
        wallet = await getWallet(block.height)
        funded = fundedFor(wallet)
        // No collateral yet: split one off the funds first; nothing else runs until it confirms.
        if (!wallet.reserved) {
          lastBlock = block.hash
          beat(true)
          if (!collateralSource(wallet)) {
            if (!reported.has("no_collateral")) {
              reported.add("no_collateral")
              console.error(JSON.stringify({ event: "worker_unfunded", address, spendable: String(spendable(wallet)), effect: "no collateral and no output to split one from; fund the worker address" }))
            }
            return
          }
          Object.assign(context, { stage: "execute", job: "collateral" })
          const built = await buildCollateralSplit({ meshBuilder: runtime.meshBuilder, wallet,
            window: { lowerSlot: String(block.slot), upperSlotExclusive: String(block.slot + 180) } })
          const res = await guardedCollateralSplit({ wallet, runtime, env, records, ledger, send })(built)
          log("worker_collateral_split", { hash: res.txHash })
          return
        }
        reported.delete("no_collateral")
      }
      const status = inspectLedger(records)
      context.stage = "choose"
      const notes = []
      const task = await choose(runtime, mesh, block, status, excluded, { prover, notes })
      provingNow = notes.filter(n => n.event === "proving").length
      for (const n of notes) {
        const key = n.event + n.drawId + (n.state ?? "")
        if (reported.has(key)) continue
        reported.add(key)
        if (n.event === "settlement_missed") console.error(JSON.stringify({ event: "worker_settlement_missed", drawId: n.drawId, deadline: n.deadline, effect: "the draw refunds; each holder signs their refund" }))
        else log("worker_" + n.event, n)
      }
      lastBlock = block.hash
      if (!active) {
        const w = await getWallet(block.height)
        console.log(JSON.stringify({ mode: "observe", network: net.name, pin, block: block.height, outputs: mesh.length,
          job: task?.job ?? "idle", spendable: String(spendable(w)), collateral: !!w.reserved, funded: fundedFor(w),
          signed: false, submitted: false }))
        stop()
        return
      }
      beat(true)
      if (!task || !running) return
      const { id, job } = task
      Object.assign(context, { drawId: id, job, hash: undefined })
      if (!affordable(wallet, job)) {
        const key = "underfunded" + job
        if (!reported.has(key)) {
          reported.add(key)
          console.error(JSON.stringify({ event: "worker_underfunded", drawId: id, job, spendable: String(spendable(wallet)) }))
        }
        return
      }
      for (const k of [...reported]) if (k.startsWith("underfunded")) reported.delete(k)
      const mode = job === "fill" || job === "contribute" ? job : "settle"
      const execute = guardedExecutor({ mode, id, wallet, runtime, env, records, ledger, send })
      context.stage = "execute"
      await perform(runtime, task, block, wallet, (body, plan) => {
        check(running && plan.action === job, "paused")
        return execute(body, plan)
      }, { prover, contributed: d => status.contributions.has(d) })
    }, { context, onRetry, delay: backoff }), () => running)
  } catch (error) {
    failed = true
    throw error
  } finally {
    prover?.stop()
    try { beat(false) } catch (error) {
      if (!failed) { context.stage = "heartbeat"; throw error }
      logWorkerError("worker_cleanup_error", { ...context, stage: "heartbeat" }, error, env)
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const context = { stage: "startup" }
  main(context).catch(error => {
    logWorkerError("worker_stopped", context, error)
    process.exitCode = 1
  })
}
