// The permissionless worker has a separate CLI and signer. No HTTP interface.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  openSync,
  closeSync,
  fsyncSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { deserializeAddress, MeshWallet, signedKeyHashes } from "@meshsdk/core"
import { Transaction, resolveTxHash } from "@meshsdk/core-cst"
import { ownerOnly } from "./connect.mjs"
import {
  workerFunding,
  connectRuntime,
  requireCheck,
  verifyFinal,
  submitTransport,
  verifyTip,
} from "./runtime.mjs"
import { createWorker, decide, GUARD, effectsMatch } from "../worker/worker.mjs"
import { refStr } from "../adapters/common.mjs"

const txRef = (i) => i.transactionId() + "#" + i.index()
const toOutput = (o, index) => ({
  index,
  address: o.address().toBech32(),
  amount: [
    { unit: "lovelace", quantity: String(o.amount().coin()) },
    ...[...(o.amount().multiasset() ?? [])].map(([unit, q]) => ({ unit, quantity: String(q) })),
  ],
  inlineDatum: o.datum()?.asInlineData()?.toCbor(),
})
const onlyAda = (u) =>
  u.output.amount.length === 1 &&
  u.output.amount[0].unit === "lovelace" &&
  !u.output.plutusData &&
  !u.output.dataHash &&
  !u.output.scriptRef &&
  !u.output.scriptHash

// Admit plain, live top-ups to the pinned worker address after three confirmations.
// Unresolved scheduler transactions cannot be admitted through the top-up path.
export async function confirmedWorkerTopUps(utxos, funding, records, carrier, provider, tipHeight) {
  requireCheck(Number.isSafeInteger(tipHeight) && tipHeight >= 3, "top-up chain height")
  const recorded = new Set(records.map(r => r.hash))
  const excluded = new Set([funding.seed, funding.reserved, refStr(carrier)])
  const checked = new Map()
  const refs = new Set()
  for (const u of utxos) {
    const {txHash, outputIndex} = u.input
    const ref = refStr(u.input)
    if (u.output.address !== funding.address || !onlyAda(u) ||
        !/^[a-f0-9]{64}$/.test(txHash) || !Number.isSafeInteger(outputIndex) || outputIndex < 0 ||
        !/^[1-9][0-9]*$/.test(u.output.amount[0].quantity) ||
        recorded.has(txHash) || excluded.has(ref)) continue
    if (!checked.has(txHash)) {
      const tx = await provider.get("txs/" + txHash)
      checked.set(txHash, tx?.hash === txHash && tx.valid_contract === true &&
        Number.isSafeInteger(tx.block_height) && tx.block_height > 0 && tipHeight - tx.block_height >= 2)
    }
    if (checked.get(txHash)) refs.add(ref)
  }
  return refs
}

// Only approved seed, confirmed worker returns and verified top-ups can fund work.
// Protect the live carrier by exact outref even when a provider omits script metadata.
export function selectWorkerInputs(utxos, funding, records, carrier, topUps = new Set()) {
  const { address, seed, reserved: collateralRef } = funding
  // Exactly the approved seed amount (workerFunding's seedLovelace); 75 tADA when none was approved.
  const seedLovelace = funding.seedLovelace ?? "75000000"
  const locked = refStr(carrier)
  requireCheck(
    seed !== locked && collateralRef !== locked && seed !== collateralRef,
    "overlapping worker inputs",
  )
  const owned = utxos.filter((u) => u.output.address === address && onlyAda(u))
  const reserves = owned.filter((u) => refStr(u.input) === collateralRef)
  requireCheck(
    reserves.length === 1 && reserves[0].output.amount[0].quantity === "5000000",
    "missing collateral",
  )
  const returns = new Set(records.filter((r) => r.confirmed?.depth >= 3).map((r) => r.hash))
  const funds = owned.filter((u) => {
    const ref = refStr(u.input)
    return (
      ref !== locked &&
      ref !== collateralRef &&
      (ref === seed ? u.output.amount[0].quantity === seedLovelace : returns.has(u.input.txHash) || topUps.has(ref))
    )
  })
  requireCheck(
    funds.length > 0 && new Set(funds.map((u) => refStr(u.input))).size === funds.length,
    "no unique approved worker funding",
  )
  return { funds, reserved: reserves[0] }
}
// The single-draw CLI keeps the original, explicitly scoped canary approval.
// The public scheduler uses its own release approval and the live selected inputs.
export function authorizeWorker(request) {
  const fee = authorizeFundedStep(request)
  requireCheck(fee + BigInt(request.feeTotal) <= 48000000n && request.count < 52, "worker budget")
  return fee
}

export function authorizeFundedStep({ mode, drawId, plan, built, wallet }) {
  const allowed =
    mode === "fill"
      ? ["fill"]
      : mode === "settle"
        ? ["merge", "begin", "progress", "settle", "sweep", "discard"]
        : mode === "contribute" ? ["contribute"] : []
  requireCheck(allowed.includes(plan.action) && /^[a-f0-9]{48}$/.test(drawId), "job outside approval")
  const sources = [...plan.spends.map((s) => s.utxo), ...plan.reads]
  const ids = sources.map((u) => u.datum?.terms?.drawId ?? u.datum?.drawId).filter(Boolean)
  requireCheck(ids.length > 0 && ids.every((id) => id === drawId), "draw mismatch")
  const tx = Transaction.fromCbor(built.tx),
    body = tx.body()
  requireCheck(
    tx.isValid() &&
      resolveTxHash(built.tx) === built.txHash &&
      body.ttl() != null &&
      body.validityStartInterval() != null &&
      body.ttl() - body.validityStartInterval() <= 180n,
    "body",
  )
  const fee = body.fee()
  requireCheck(
    fee > 0n && fee <= (mode === "contribute" ? 1500000n : 2000000n),
    "unexpected transaction fee",
  )
  const collateral = body.collateral()?.values() ?? []
  requireCheck(
    collateral.length === 1 &&
      txRef(collateral[0]) === refStr(wallet.reserved.input) &&
      (body.totalCollateral() ?? 5000000n) <= 5000000n &&
      (!body.collateralReturn() || body.collateralReturn().address().toBech32() === wallet.address),
    "collateral",
  )
  const funds = new Map(wallet.funds.map((u) => [refStr(u.input), u]))
  const planned = new Set(plan.spends.filter((s) => s.redeemer !== null).map((s) => refStr(s.utxo.ref)))
  let paid = 0n
  for (const i of body.inputs().values()) {
    const ref = txRef(i)
    if (planned.delete(ref)) continue
    const source = funds.get(ref)
    requireCheck(
      source && onlyAda(source) && source.output.address === wallet.address,
      "unapproved spending input",
    )
    paid += BigInt(source.output.amount[0].quantity)
  }
  const required = fee + (plan.action === "begin" ? 12000000n : 0n)
  requireCheck(paid >= required, "insufficient spendable worker funds")
  const outputs = body.outputs().map(toOutput)
  requireCheck(!planned.size && effectsMatch(plan, outputs), "planned effects")
  for (const out of outputs.slice(plan.outputs.length)) {
    requireCheck(
      out.address === wallet.address && out.amount.length === 1 && !out.inlineDatum,
      "foreign change",
    )
    paid -= BigInt(out.amount[0].quantity)
  }
  requireCheck(paid === required, "unexpected net spend")
  return fee
}
export function follow(obs) {
  if (obs.kind !== "included") return "wait"
  if (!obs.validContract || obs.effects === "mismatch") return "halt"
  if (obs.depth >= 3 && obs.effects === "verified") return "confirmed"
  return "wait"
}
export function save(path, record) {
  const tmp = path + ".new"
  const fd = openSync(tmp, "w", 0o600)
  try {
    writeFileSync(fd, JSON.stringify(record) + "\n")
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
  const dir = openSync(resolve(path, ".."), "r")
  try {
    fsyncSync(dir)
  } finally {
    closeSync(dir)
  }
}

// Shared by the single-draw CLI and the separately authorized serial scheduler.
export function guardedExecutor({ mode, id, wallet, runtime, env, records, ledger, send, scheduled = false }) {
  const { address } = wallet
  let signer
  return async (built, plan) => {
    const request = { mode, drawId: id, plan, built, wallet }
    if (scheduled) requireCheck(
      env.SD_APPROVE_SCHEDULE === runtime.dep.manifestDigest + ":confirmed-inputs-v1",
      "scheduler approval",
    )
    const fee = scheduled
      ? authorizeFundedStep(request)
      : authorizeWorker({
          ...request,
          feeTotal: records.reduce((n, r) => n + BigInt(r.fee), 0n),
          count: records.length,
        })
    if (!signer) {
      ownerOnly(env.SD_WORKER_MNEMONIC_FILE)
      const words = readFileSync(env.SD_WORKER_MNEMONIC_FILE, "utf8").trim().split(/\s+/)
      signer = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } })
      await signer.init?.()
      requireCheck((await signer.getChangeAddress()) === address, "unexpected signer")
    }
    const signed = await signer.signTx(built.tx, false, true)
    const keys = await signedKeyHashes(signed)
    requireCheck(
      keys.length === 1 && keys[0] === deserializeAddress(address).pubKeyHash,
      "unexpected witness",
    )
    const hash = built.txHash
    const units = await verifyFinal(runtime, signed, hash)
    const bytes = signed.length / 2
    requireCheck(units.length > 0, "no script evaluation")
    if (plan.action === "progress")
      requireCheck(
        bytes <= GUARD.bytes &&
          units.reduce((n, u) => n + u.mem, 0) <= GUARD.mem &&
          units.reduce((n, u) => n + u.steps, 0) <= GUARD.cpu,
        "checkpoint guard",
      )
    requireCheck(!records.some((r) => r.hash === hash), "repeated body")
    const entry = { id, job: plan.action, hash, fee: String(fee), bytes, units }
    records.push({ ...entry, unsigned: built.tx })
    save(ledger, records) // crash or transport ambiguity leaves just one hash to follow
    console.log(JSON.stringify(entry))
    return { ...(await send(signed, hash)), txHash: hash }
  }
}

async function run() {
  process.umask(0o077)
  const env = process.env,
    digest = env.VITE_SEALDRAW_MANIFEST_SHA256
  const [mode, id] = process.argv.slice(2)
  requireCheck(
    ["observe", "fill", "settle"].includes(mode) && /^[a-f0-9]{48}$/.test(id) && process.argv.length === 4,
    "need mode and one draw",
  )
  const runtime = await connectRuntime({
    envFile: env.SD_PROVIDER,
    manifestPath: env.SD_MANIFEST,
    digest,
    blueprintPath: resolve("../blueprint/plutus.json"),
  })
  const { chain, provider, meshBuilder, evaluate } = runtime
  const tip = async () => {
    const t = await provider.get("blocks/latest")
    verifyTip(t)
    return t
  }
  if (mode === "observe") {
    const state = await chain.drawState(id)
    const job = decide(chain.ctx, state, BigInt((await tip()).time) * 1000n)
    console.log(JSON.stringify({ id, job: job.job, reason: job.reason }))
    return
  }
  requireCheck(env.SD_APPROVE_WORKER === digest + ":" + id + ":" + mode, "worker approval")
  const state = env.SD_STATE
  mkdirSync(state, { recursive: true, mode: 0o700 })
  ownerOnly(state)
  const lock = join(state, "worker.lock")
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 })
  process.on("exit", () => unlinkSync(lock))
  const ledger = join(state, digest + "-worker.json")
  const records = existsSync(ledger) ? JSON.parse(readFileSync(ledger, "utf8")) : []
  const funding = await workerFunding(runtime, env, records)
  const { address } = funding
  const send = submitTransport(env.SD_PROVIDER)
  const deadline = Date.now() + 105 * 60 * 1000
  for (;;) {
    requireCheck(Date.now() < deadline, "worker time limit")
    const previous = records.at(-1)
    if (previous && !previous.confirmed) {
      const obs = await chain.txStatus(previous.hash, { unsignedTxCbor: previous.unsigned })
      const result = follow(obs)
      console.log(JSON.stringify({ hash: previous.hash, result, depth: obs.depth }))
      requireCheck(result !== "halt", "contract or effects failed")
      if (result !== "confirmed") {
        await wait(15000)
        continue
      }
      previous.confirmed = { depth: obs.depth, slot: obs.slot, block: obs.blockHash }
      save(ledger, records)
      if (previous.id === id && ((mode === "fill" && previous.job === "fill") || previous.job === "sweep"))
        return
    }
    const block = await tip()
    const utxos = await provider.fetchAddressUTxOs(address)
    const { funds, reserved } = selectWorkerInputs(utxos, funding, records, runtime.manifest.drawReferenceRef)
    const wallet = { address, reserved, funds, utxos: async () => funds }
    const execute = guardedExecutor({ mode, id, wallet, runtime, env, records, ledger, send })
    const worker = createWorker({
      reader: chain,
      meshBuilder,
      evaluate,
      wallet,
      execute,
      window: { lowerSlot: String(block.slot), upperSlotExclusive: String(block.slot + 180) },
    })
    const result = await worker.runStep(id, BigInt(block.time) * 1000n)
    console.log(JSON.stringify({ id, job: result.job, status: result.status, hash: result.txHash }))
    if (!result.txHash) {
      requireCheck(!["blocked", "stopped", "halted"].includes(result.job), "job blocked")
      return
    }
    await wait(15000)
  }
}
if (import.meta.url === "file://" + process.argv[1])
  run().catch(() => {
    console.error(
      "Worker stopped. Reconcile the recorded hash and check scope, funding, evaluator and pinned release before resuming.",
    )
    process.exitCode = 1
  })
