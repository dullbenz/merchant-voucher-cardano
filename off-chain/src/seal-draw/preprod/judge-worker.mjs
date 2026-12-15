// Isolated Preprod-only process. No HTTP port or wallet RPC. One worker funding
// chain, one outstanding transaction and one durable fee ledger for this pin.
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { resolve, join } from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout as wait } from "node:timers/promises"
import { serializeData } from "@meshsdk/core"
import { resolveTxHash } from "@meshsdk/core-cst"
import { buildEvaluated, classify, refStr, withinWindow } from "../adapters/common.mjs"
import { ORDER_LOVELACE, orderData, nodeName } from "../chain/abi.mjs"
import { drawState, toBech32 } from "../chain/decode.mjs"
import { contribute } from "../chain/plans.mjs"
import { keyOf } from "../chain/manifest.mjs"
import { createWorker, decide } from "../worker/worker.mjs"
import { eligible } from "../worker/seal-poller.mjs"
import { ownerOnly } from "./connect.mjs"
import { logWorkerError } from "./worker-log.mjs"
import { connectRuntime, requireCheck as check, submitTransport, verifyTip, workerFunding } from "./runtime.mjs"
import { confirmedWorkerTopUps, selectWorkerInputs, guardedExecutor, save, follow } from "./worker-canary.mjs"
import { heartbeatRecord } from "./worker-health.mjs"

/** The pilot's pin: the default, so an unchanged pilot worker configuration runs exactly as before. */
export const pin = "243baca2e6c5ea261d584a32afdd81b4072efbf809211616cb155bfd64c16b0d"
const PILOT_PIN = pin
const settlement = ["merge","begin","progress","settle","sweep","discard"]
const permitted = new Set(["fill","contribute",...settlement])
const hash32 = /^[a-f0-9]{64}$/
const drawId = /^[a-f0-9]{48}$/

/**
 * The release this worker process serves: SD_WORKER_PIN, or the pilot's pin.
 * It must be a pin the deployed app signs for: the current one, or one of the
 * legacy pins, so the pilot worker keeps running after V2 becomes current.
 */
export function workerPin(env) {
  const p = env.SD_WORKER_PIN ?? pin
  check(hash32.test(p), "worker pin")
  const legacy = String(env.VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S ?? "").split(",").map(s => s.trim()).filter(Boolean)
  check(legacy.every(x => hash32.test(x)), "legacy pins")
  check(env.VITE_SEALDRAW_MANIFEST_SHA256 === p || legacy.includes(p), "worker scope")
  return p
}

export function approved(env, mode = "observe", p = workerPin(env)) {
  check(!env.SEALDRAW_ROUTE_FILE, "worker scope")
  check(["observe","run"].includes(mode), "worker mode")
  if (mode === "observe") {
    check(!env.SD_WORKER_MNEMONIC_FILE, "no key in observe")
    return { active:false, seal:false, pin:p }
  }
  check(env.SD_WORKER_MNEMONIC_FILE && env.SD_APPROVE_SCHEDULE === p + ":confirmed-inputs-v1", "approval")
  const seal = env.SD_APPROVE_SEAL === p + ":1500000"
  check(!env.SD_APPROVE_SEAL || seal, "contribution approval")
  return { active:true, seal, pin:p }
}

/**
 * Lock files. The pilot keeps `worker.lock`; any other release gets its own,
 * so two release workers can share a state directory without sharing a lock.
 * With SD_WORKER_LOCKS (a directory shared by every worker on the host), a
 * second lock named by the worker's payment key makes two processes with the
 * same key (and so the same spendable inputs and collateral) impossible.
 */
export function lockPaths(env, p, address, state) {
  const own = join(state, p === pin ? "worker.lock" : "worker-" + p + ".lock")
  const dir = env.SD_WORKER_LOCKS
  if (dir === undefined || dir === "") return [own]
  check(dir.startsWith("/"), "worker locks directory")
  return [own, join(dir, "key-" + keyOf(address, "worker address") + ".lock")]
}

/**
 * Worker keys of the other release workers on this host (SD_PEER_WORKER_ADDRESSES,
 * comma-separated). Inputs are partitioned by key: each release worker has its
 * own funding, inputs and collateral. A release other than the pilot must
 * name its peers, and no peer may share this worker's key.
 */
export function peerKeys(env, p, address) {
  const own = keyOf(address, "worker address")
  const list = String(env.SD_PEER_WORKER_ADDRESSES ?? "").split(",").map(s => s.trim()).filter(Boolean)
  check(p === pin || list.length > 0, "peer workers required")
  const keys = list.map(a => keyOf(a, "peer worker address"))
  check(!keys.includes(own), "worker key shared with another release worker")
  check(new Set(keys).size === keys.length, "peer workers repeated")
  return keys
}

export function inspectLedger(records) {
  check(Array.isArray(records), "worker records")
  const seen = new Set(), contributions = new Set(), deposits = new Set()
  let total = 0n
  for (const [i,r] of records.entries()) {
    check(drawId.test(r.id) && permitted.has(r.job) && hash32.test(r.hash) &&
      !seen.has(r.hash) && resolveTxHash(r.unsigned) === r.hash, "ledger")
    check(r.confirmed ? r.confirmed.depth >= 3 : i === records.length-1, "unresolved earlier hash")
    const fee = BigInt(r.fee)
    check(fee > 0n && fee <= (r.job === "contribute" ? 1500000n : 2000000n), "fee")
    total += fee
    if (r.job === "contribute") {
      check(!contributions.has(r.id), "repeated contribution")
      contributions.add(r.id)
    }
    if (r.job === "begin") {
      check(!deposits.size, "one outstanding deposit")
      deposits.add(r.id)
    }
    if (r.confirmed && ["settle","discard"].includes(r.job)) deposits.delete(r.id)
    seen.add(r.hash)
  }
  // Keep totals for accounting. Only verified spendable inputs authorize the next step.
  return { contributions, deposits, total }
}

// Require a real, successful, depth-three key-funded order. A loose datum at the
// script alone is insufficient. Lace can pay from a different account address.
export async function confirmedOrder(provider, block, manifest, order, excluded) {
  const { txHash, outputIndex } = order.ref
  if (!hash32.test(txHash) || order.lovelace !== ORDER_LOVELACE || Object.keys(order.assets).length ||
      !order.datum.owner?.key || !order.datum.holder?.key || excluded.has(order.datum.owner.key) ||
      toBech32(order.datum.owner) !== toBech32(order.datum.holder)) return false
  const tx = await provider.get("txs/" + txHash)
  if (tx?.hash !== txHash || tx.valid_contract !== true || !Number.isSafeInteger(tx.block_height) ||
      tx.block_height < 1 || block.height - tx.block_height < 2) return false
  const u = await provider.get("txs/" + txHash + "/utxos")
  const outputs = u?.outputs?.filter(o => o.output_index === outputIndex)
  const output = outputs?.[0]
  const payers = u?.inputs?.filter(i => !i.reference && !i.collateral)
  if (!payers?.length || outputs?.length !== 1 || output.address !== manifest.drawAddress ||
      output.consumed_by_tx !== null || output.collateral || output.reference_script_hash ||
      output.inline_datum !== serializeData(orderData(order.datum)) || output.amount?.length !== 1 ||
      output.amount[0].unit !== "lovelace" || output.amount[0].quantity !== String(ORDER_LOVELACE)) return false
  try { return payers.every(i => !excluded.has(keyOf(i.address,"order payment"))) }
  catch { return false }
}

export async function scan(runtime) {
  const { manifest, provider } = runtime
  const address = manifest.drawAddress
  const all = []
  for (let page = 1; page <= 32; page++) {
    let rows
    try { rows = await provider.get("addresses/" + address + "/utxos?count=100&page=" + page) }
    catch (error) {
      // A never-used address may return 404. The pilot verifies all eight
      // admissions are still live; V2 has no count, so its authentic factory
      // must be live instead.
      if (page === 1 && (error.status === 404 || /\b404\b/.test(error.message))) {
        const dep = await runtime.chain.deployment()
        if (dep && (runtime.chain.ctx.release === 2 ? dep.remainingCreates === undefined : dep.remainingCreates === 8)) return []
      }
      throw error
    }
    check(Array.isArray(rows) && rows.length <= 100,"incomplete scan")
    for (const row of rows) {
      if (row.address !== address || row.reference_script_hash || !hash32.test(row.tx_hash)) continue
      all.push(await provider.toUTxO(row,row.tx_hash))
    }
    if (rows.length < 100) return all
  }
  throw Error("scan limit")
}

// Plan on a single snapshot. No submitter runs in parallel with another plan.
// A subsequent live evaluation and exact input check precede every submission.
export async function choose(runtime, mesh, block, status, excluded, seal, wall = Date.now()) {
  const { chain, provider, manifest } = runtime
  const ctx = chain.ctx
  const now = BigInt(block.time)*1000n
  const all = []
  for (const u of mesh) {
    try { all.push(classify(u,ctx)) } catch { /* ignore unrelated data */ }
  }
  const pots = all.filter(p => p.kind === "pot" && drawId.test(p.datum.terms.drawId) &&
    p.assets[ctx.policy+p.datum.terms.drawId] === 1n)
    .sort((a,b) => Number(a.datum.terms.close - b.datum.terms.close) || refStr(a.ref).localeCompare(refStr(b.ref)))
  // The pilot's factory admits at most eight draws, so more is a misread; V2 has no count.
  check((ctx.release === 2 || pots.length <= 8) && new Set(pots.map(p => p.datum.terms.drawId)).size === pots.length, "draw count")
  if (seal) for (const [id,node] of eligible(mesh,ctx,now,BigInt(wall))) {
    if (!status.contributions.has(id)) return {id,job:"contribute",node}
  }
  const later = []
  for (const p of pots) {
    const t = p.datum.terms, id = t.drawId
    const state = drawState(all,id)
    if (state.node && state.node.assets[ctx.policy+nodeName(id)] !== 1n) continue
    if (state.pot.datum.status.kind === "open" && state.node && now < t.close) {
      if (BigInt(wall) >= t.close || BigInt(state.node.datum.sold) >= t.maxIssued) continue
      for (const order of state.orders) {
        if (await confirmedOrder(provider,block,manifest,order,excluded))
          return {id,job:"fill",state:{...state, orders:[order]}}
      }
      continue
    }
    const {job} = decide(ctx,state,now)
    if (!settlement.includes(job) || (job === "begin" && status.deposits.size) ||
        (job === "merge" && !state.node?.datum.sold)) continue
    later.push({id,job,state})
  }
  return later[0]
}

export async function reconcile(chain, records, persist) {
  const r = records.at(-1)
  if (!r || r.confirmed) return true
  const obs = await chain.txStatus(r.hash, {unsignedTxCbor:r.unsigned})
  const result = follow(obs)
  check(result !== "halt","invalid contract or effects")
  if (result !== "confirmed") return false
  r.confirmed = {depth:obs.depth,slot:obs.slot,block:obs.blockHash}
  persist(records)
  return true
}

export async function perform(runtime, task, block, wallet, execute) {
  const { chain, meshBuilder, evaluate } = runtime
  const now = BigInt(block.time)*1000n
  const window = {lowerSlot:String(block.slot),upperSlotExclusive:String(block.slot+180)}
  if (task.job === "contribute") {
    const plan = withinWindow(contribute(chain.ctx, {
      node:task.node, nonce:randomBytes(32).toString("hex"), nowMs:now,
    }),window)
    const { built } = await buildEvaluated({meshBuilder, evaluate, plan, scripts:await chain.scripts(),
      payer:{changeAddress:wallet.address,utxos:wallet.funds,reserved:wallet.reserved}})
    return execute(built,plan)
  }
  const worker = createWorker({
    reader:{...chain, drawState:async id => { check(id === task.id,"draw"); return task.state }},
    meshBuilder, evaluate, wallet, window,
    execute:(built,plan) => {
      check(plan.action === task.job,"plan changed")
      return execute(built,plan)
    },
  })
  const res = await worker.runStep(task.id,now)
  if (!res.txHash) throw new Error(res.reason ?? "job returned no transaction hash", { cause: res.error })
  return res
}

/** Smallest approved balance with which a worker can begin a verification: the 12 tADA deposit plus 2 tADA of fees. */
export const WORKER_MIN_FUNDS = 14_000_000n
export function fundedFor(wallet) {
  const total = (wallet?.funds ?? []).reduce((n,u) => n + BigInt(u.output.amount.find(a => a.unit === "lovelace")?.quantity ?? 0), 0n)
  return !!wallet?.reserved && total >= WORKER_MIN_FUNDS
}

export async function polling(tick, running, delay=wait) {
  while (running()) {
    const start = Date.now()
    await tick()
    if (running()) await delay(Math.max(0,1000-(Date.now()-start)))
  }
}

/**
 * Stages that only read the chain or the local ledger. A transient provider failure
 * (no HTTP response, network reset, 408/425/429, 5xx) in one of them is retried with
 * backoff instead of stopping the worker. Nothing is retried in `execute`: a failure
 * there may follow a submission, so it stays fatal and is reconciled on restart.
 */
export const READ_STAGES = Object.freeze(["read_tip","scan","reconcile","choose","select_inputs"])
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

async function main(context) {
  process.umask(0o077)
  const env = process.env
  check(process.argv.length <= 3,"arguments")
  const {active,seal,pin} = approved(env,process.argv[2])
  context.stage = "connect"
  const runtime = await connectRuntime({envFile:env.SD_PROVIDER, manifestPath:env.SD_MANIFEST,
    digest:pin,blueprintPath:resolve("../blueprint/plutus.json")})
  const {provider,chain,manifest} = runtime
  const state = env.SD_STATE
  ownerOnly(state)
  check(lstatSync(state).isDirectory(),"state directory")
  check(env.SD_WORKER_ADDRESS,"worker address")
  // A running worker must publish readiness somewhere the service reads; a new release needs an absolute path.
  const hb = env.SD_WORKER_HEARTBEAT ?? ""
  check(!active || (hb !== "" && (pin === PILOT_PIN || hb.startsWith("/"))),"heartbeat path")
  const peers = peerKeys(env,pin,env.SD_WORKER_ADDRESS)
  const locks = lockPaths(env,pin,env.SD_WORKER_ADDRESS,state), ledger = join(state,pin+"-worker.json")
  const held = []
  process.on("exit",() => { for (const l of held) unlinkSync(l) })
  for (const l of locks) {
    writeFileSync(l,String(process.pid),{flag:"wx",mode:0o600})
    held.push(l)
  }
  if (existsSync(ledger)) {
    ownerOnly(ledger)
    const f = lstatSync(ledger)
    check(f.isFile() && f.nlink === 1,"ledger file")
  }
  const records = existsSync(ledger) ? JSON.parse(readFileSync(ledger,"utf8")) : []
  inspectLedger(records)
  context.stage = "funding"
  const funding = await workerFunding(runtime,env,records)
  const {address} = funding
  check(address === env.SD_WORKER_ADDRESS,"worker address")
  const excluded = new Set([...[address,manifest.drawReferenceAddress,manifest.bootstrapAddress].map(a=>keyOf(a,"role")), ...peers])
  const getWallet = async (tipHeight) => {
    const items = await provider.fetchAddressUTxOs(address)
    const topUps = await confirmedWorkerTopUps(items,funding,records,manifest.drawReferenceRef,provider,tipHeight)
    const {funds,reserved} = selectWorkerInputs(items,funding,records,manifest.drawReferenceRef,topUps)
    return {address,funds,reserved,utxos:async()=>funds}
  }
  const send = active ? submitTransport(env.SD_PROVIDER, (error, hash) =>
    logWorkerError("worker_submit_unknown", { ...context, hash }, error, env)) : null
  let running = true, lastBlock, lastBeat = 0
  const stop = () => { running=false }
  process.once("SIGTERM",stop)
  process.once("SIGINT",stop)
  // Readiness, not liveness: funded and stall state go into every heartbeat.
  let funded = false, followingSince = null
  const beat = ready => {
    if (!active) return
    const path = env.SD_WORKER_HEARTBEAT
    const ms = Date.now()
    const pending = records.at(-1)?.confirmed ? null : records.at(-1)?.hash ?? null
    if (!pending) followingSince = null
    else followingSince ??= ms
    const record = heartbeatRecord({pin,release:chain.ctx.release,ms,running:ready,funded,following:pending,followingSince:pending ? followingSince : null})
    writeFileSync(path+".tmp", JSON.stringify(record), {mode:0o644})
    chmodSync(path+".tmp",0o644)
    renameSync(path+".tmp",path)
    lastBeat = ms
  }
  let failed = false
  try {
    // A transient read failure marks the worker not ready (V2 Create closes) and retries.
    const onRetry = (error, n) => {
      logWorkerError("worker_provider_retry", { ...context, attempt:n+1, retryMs:backoffMs(n) }, error, env)
      beat(false)
    }
    // Sleep in one-second slices so SIGTERM during a backoff stops within about a second.
    const backoff = async ms => { for (const end = Date.now()+ms; running && Date.now() < end;) await wait(Math.min(1000, end-Date.now())) }
    await polling(retryingTick(async () => {
      Object.assign(context, { stage:"read_tip", drawId:undefined, job:undefined, hash:undefined, block:undefined })
      const block = await provider.get("blocks/latest")
      verifyTip(block)
      check(hash32.test(block.hash) && Number.isSafeInteger(block.height) && block.height > 0,"block identity")
      if (lastBlock === block.hash) {
        if (Date.now()-lastBeat > 15000) beat(true)
        return
      }
      Object.assign(context, { stage:"scan", block:block.height })
      const mesh = await scan(runtime)
      Object.assign(context, { stage:"reconcile", hash:records.at(-1)?.hash })
      const clear = await reconcile(chain,records,items => save(ledger,items))
      if (!clear) {
        lastBlock=block.hash
        console.log(JSON.stringify({following:records.at(-1).hash}))
        if (!active) stop()
        else beat(true)
        return
      }
      if (active) {
        // Funded only with approved, confirmed inputs enough for a verification deposit and fees.
        try { funded = fundedFor(await getWallet(block.height)) } catch { funded = false }
      }
      const status = inspectLedger(records)
      context.stage = "choose"
      const task = await choose(runtime,mesh,block,status,excluded,seal)
      lastBlock=block.hash
      if (!active) {
        await getWallet(block.height)
        console.log(JSON.stringify({mode:"observe",magic:1,pin,block:block.height,outputs:mesh.length,
          job:task?.job??"idle",confirmedFunding:true,signed:false,submitted:false}))
        stop()
        return
      }
      beat(true)
      if (!task || !running) return
      const {id,job} = task
      Object.assign(context, { stage:"select_inputs", drawId:id, job, hash:undefined })
      const wallet = await getWallet(block.height)
      const mode = job === "fill" || job === "contribute" ? job : "settle"
      const execute = guardedExecutor({mode,id,wallet,runtime,env,records,ledger,send,scheduled:true})
      context.stage = "execute"
      await perform(runtime,task,block,wallet,(body,plan) => {
        check(running && plan.action===job,"paused")
        return execute(body,plan)
      })
    },{context,onRetry,delay:backoff}),() => running)
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { beat(false) } catch (error) {
      if (!failed) { context.stage = "heartbeat"; throw error }
      logWorkerError("worker_cleanup_error", { ...context, stage:"heartbeat" }, error, env)
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const context = { stage:"startup" }
  main(context).catch(error => {
    logWorkerError("worker_stopped", context, error)
    process.exitCode=1
  })
}
