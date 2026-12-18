// Funding, authorization and the guarded signer of the operator worker
// (worker-service.mjs). The worker may spend any plain ADA output at its own
// address once confirmed (its funding, top-ups and its own change), never its
// collateral, a reference script or an output of a transaction still being
// followed. It keeps one 5 ADA collateral output, splitting one off its funds
// with a plain key transaction when there is none. No HTTP interface.
import { readFileSync, renameSync, openSync, closeSync, fsyncSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { deserializeAddress, MeshWallet, signedKeyHashes, spend, output, validity } from "@meshsdk/core"
import { Transaction, resolveTxHash } from "@meshsdk/core-cst"
import { PRESET } from "../chain/abi.mjs"
import { ownerOnly } from "./connect.mjs"
import { requireCheck, verifyFinal, WORKER_COLLATERAL, DEPTH } from "./runtime.mjs"
import { GUARD, effectsMatch, WORKER_FEE_CAP, CONTRIBUTE_FEE_CAP } from "../worker/worker.mjs"
import { refStr } from "../adapters/common.mjs"

/** Actions the worker may sign, by mode. It never creates, orders, refunds, claims or reclaims. */
export const WORKER_ACTIONS = Object.freeze({
  fill: ["fill"],
  contribute: ["contribute"],
  settle: ["merge", "begin", "progress", "settle", "sweep", "discard", "count", "close"],
})
/** The collateral split: a plain key transaction of one or two inputs, about 0.17 ADA. */
export const SPLIT_FEE_CAP = 500_000n
/** Smallest output a collateral is split from: the collateral, the fee and a change output. */
export const SPLIT_SOURCE_MIN = WORKER_COLLATERAL + 3_000_000n
export const feeCapOf = action =>
  action === "contribute" ? CONTRIBUTE_FEE_CAP : action === "collateral" ? SPLIT_FEE_CAP : WORKER_FEE_CAP
/** Longest validity a worker transaction may have, in slots (the plans' TTL). */
export const MAX_VALIDITY_SLOTS = 180n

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

const lovelaceOf = (u) => BigInt(u.output.amount[0].quantity)
const byRef = (a, b) => (refStr(a.input) < refStr(b.input) ? -1 : 1)

/**
 * The refs of plain ADA outputs at the worker address that are safe to
 * spend: produced by a worker transaction confirmed DEPTH deep, or by any
 * other transaction that is valid and DEPTH deep (funding and top-ups, of
 * any amount). Outputs of a worker transaction still being followed, and the
 * release's reference scripts (`locked`), are never admitted. `seen` caches
 * confirmed transactions between calls.
 */
export async function confirmedWorkerOutputs(utxos, address, records, locked, provider, tipHeight, seen = new Map()) {
  requireCheck(Number.isSafeInteger(tipHeight) && tipHeight >= DEPTH, "chain height")
  const own = new Set(records.filter((r) => r.confirmed?.depth >= DEPTH).map((r) => r.hash))
  const pending = new Set(records.filter((r) => !r.confirmed).map((r) => r.hash))
  const excluded = new Set(locked.map(refStr))
  const refs = new Set()
  for (const u of utxos) {
    const { txHash, outputIndex } = u.input
    const ref = refStr(u.input)
    if (u.output.address !== address || !onlyAda(u) ||
        !/^[a-f0-9]{64}$/.test(txHash) || !Number.isSafeInteger(outputIndex) || outputIndex < 0 ||
        !/^[1-9][0-9]*$/.test(u.output.amount[0].quantity) ||
        pending.has(txHash) || excluded.has(ref)) continue
    if (!own.has(txHash) && seen.get(txHash) !== true) {
      const tx = await provider.get("txs/" + txHash)
      const deep = tx?.hash === txHash && tx.valid_contract === true &&
        Number.isSafeInteger(tx.block_height) && tx.block_height > 0 && tipHeight - tx.block_height >= DEPTH - 1
      if (deep) seen.set(txHash, true)
      else continue
    }
    refs.add(ref)
  }
  return refs
}

/**
 * The worker wallet from its address's outputs: the collateral is the first
 * (by out-ref) confirmed output of exactly WORKER_COLLATERAL, or null when
 * there is none; every other confirmed plain ADA output is spendable.
 * Reference scripts are excluded by exact out-ref even when a provider omits
 * script metadata.
 */
export function selectWorkerInputs(utxos, address, locked, confirmed) {
  const refs = new Set(locked.map(refStr))
  const owned = utxos.filter((u) =>
    u.output.address === address && onlyAda(u) && !refs.has(refStr(u.input)) && confirmed.has(refStr(u.input)))
  requireCheck(new Set(owned.map((u) => refStr(u.input))).size === owned.length, "repeated worker output")
  const reserved = owned.filter((u) => lovelaceOf(u) === WORKER_COLLATERAL).sort(byRef)[0] ?? null
  return { funds: owned.filter((u) => u !== reserved), reserved }
}

/** Total spendable lovelace (the collateral excluded). */
export const spendable = (wallet) => (wallet?.funds ?? []).reduce((n, u) => n + lovelaceOf(u), 0n)

/** The output a collateral is split from: the largest fund of at least SPLIT_SOURCE_MIN, or null. */
export function collateralSource(wallet) {
  const ok = wallet.funds.filter((u) => lovelaceOf(u) >= SPLIT_SOURCE_MIN)
  return ok.sort((a, b) => (lovelaceOf(a) === lovelaceOf(b) ? byRef(a, b) : lovelaceOf(a) > lovelaceOf(b) ? -1 : 1))[0] ?? null
}

/** Builds the split: one fund in, WORKER_COLLATERAL then the change out, both to the worker. */
export async function buildCollateralSplit({ meshBuilder, wallet, window }) {
  const source = collateralSource(wallet)
  requireCheck(!wallet.reserved && source, "no output to split a collateral from")
  return meshBuilder.build([
    spend.pubKey({ utxo: source }),
    output({ address: wallet.address, value: { lovelace: WORKER_COLLATERAL } }),
    validity({ invalidBefore: BigInt(window.lowerSlot), invalidHereafter: BigInt(window.upperSlotExclusive) }),
  ], { payer: { changeAddress: wallet.address, utxos: [] } })
}

/**
 * A split is a plain key transaction: worker funds in; the collateral first,
 * then at most one change output, both ADA-only to the worker address; no
 * script, collateral, mint, withdrawal, certificate or reference input.
 */
export function authorizeCollateralSplit({ built, wallet }) {
  const tx = Transaction.fromCbor(built.tx),
    body = tx.body()
  requireCheck(!wallet.reserved, "collateral already present")
  requireCheck(
    tx.isValid() &&
      resolveTxHash(built.tx) === built.txHash &&
      body.ttl() != null &&
      body.validityStartInterval() != null &&
      body.ttl() - body.validityStartInterval() <= MAX_VALIDITY_SLOTS,
    "body",
  )
  const fee = body.fee()
  requireCheck(fee > 0n && fee <= SPLIT_FEE_CAP, "unexpected transaction fee")
  const empty = (x) => x == null || (typeof x.size === "function" ? x.size() === 0 : (x.values?.() ?? x).length === 0)
  requireCheck(
    empty(body.collateral()) && empty(body.mint()) && empty(body.withdrawals()) && empty(body.certs()) &&
      empty(body.referenceInputs()) && empty(tx.witnessSet().redeemers()) && !body.scriptDataHash(),
    "not a plain transaction",
  )
  const funds = new Map(wallet.funds.map((u) => [refStr(u.input), u]))
  let paid = 0n
  const used = new Set()
  for (const i of body.inputs().values()) {
    const ref = txRef(i)
    const source = funds.get(ref)
    requireCheck(source && !used.has(ref), "unapproved spending input")
    used.add(ref)
    paid += lovelaceOf(source)
  }
  const outputs = body.outputs().map(toOutput)
  requireCheck(
    outputs.length >= 1 && outputs.length <= 2 &&
      outputs.every((o) => o.address === wallet.address && o.amount.length === 1 && !o.inlineDatum) &&
      body.outputs().every((o) => !o.scriptRef?.() && !o.datum?.()) &&
      BigInt(outputs[0].amount[0].quantity) === WORKER_COLLATERAL,
    "collateral outputs",
  )
  requireCheck(paid === outputs.reduce((n, o) => n + BigInt(o.amount[0].quantity), 0n) + fee, "unexpected net spend")
  return fee
}
export function authorizeFundedStep({ mode, drawId, plan, built, wallet }) {
  const allowed = WORKER_ACTIONS[mode] ?? []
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
      body.ttl() - body.validityStartInterval() <= MAX_VALIDITY_SLOTS,
    "body",
  )
  const fee = body.fee()
  requireCheck(
    fee > 0n && fee <= feeCapOf(plan.action),
    "unexpected transaction fee",
  )
  const collateral = body.collateral()?.values() ?? []
  requireCheck(
    collateral.length === 1 &&
      txRef(collateral[0]) === refStr(wallet.reserved.input) &&
      (body.totalCollateral() ?? WORKER_COLLATERAL) <= WORKER_COLLATERAL &&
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
  const required = fee + (plan.action === "begin" ? PRESET.verifyDeposit : 0n)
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
  if (obs.depth >= DEPTH && obs.effects === "verified") return "confirmed"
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

/**
 * The worker key's signer: one witness, the key's own; the final serialized
 * transaction passes the service's final check (runtime.mjs verifyFinal)
 * under the action's fee cap; the hash is written durably to the ledger
 * before the single send. The key is read from SD_WORKER_MNEMONIC_FILE
 * (owner-only) and never logged.
 */
function workerSigner({ address, runtime, env, records, ledger, send }) {
  let signer
  return async (built, { id, job, fee, check = () => {} }) => {
    if (!signer) {
      ownerOnly(env.SD_WORKER_MNEMONIC_FILE)
      const words = readFileSync(env.SD_WORKER_MNEMONIC_FILE, "utf8").trim().split(/\s+/)
      signer = new MeshWallet({ networkId: runtime.net.id, key: { type: "mnemonic", words } })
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
    const units = await verifyFinal(runtime, signed, hash, { maxFee: feeCapOf(job) })
    const bytes = signed.length / 2
    check(units, bytes)
    requireCheck(!records.some((r) => r.hash === hash), "repeated body")
    const entry = { id, job, hash, fee: String(fee), bytes, units }
    records.push({ ...entry, unsigned: built.tx })
    save(ledger, records) // crash or transport ambiguity leaves just one hash to follow
    console.log(JSON.stringify(entry))
    return { ...(await send(signed, hash)), txHash: hash }
  }
}

/**
 * Signs and sends one worker transaction after every check: the action is in
 * the mode's list and for this draw, the body spends only worker funds and
 * pays exactly the plan, the fee is under its cap and, for a checkpoint, the
 * guard holds; then as workerSigner.
 */
export function guardedExecutor({ mode, id, wallet, runtime, env, records, ledger, send }) {
  const sign = workerSigner({ address: wallet.address, runtime, env, records, ledger, send })
  return async (built, plan) => {
    const fee = authorizeFundedStep({ mode, drawId: id, plan, built, wallet })
    return sign(built, {
      id, job: plan.action, fee,
      check: (units, bytes) => {
        requireCheck(units.length > 0, "no script evaluation")
        if (plan.action === "progress")
          requireCheck(
            bytes <= GUARD.bytes &&
              units.reduce((n, u) => n + u.mem, 0) <= GUARD.mem &&
              units.reduce((n, u) => n + u.steps, 0) <= GUARD.cpu,
            "checkpoint guard",
          )
      },
    })
  }
}

/** Signs and sends the collateral split (ledger job "collateral", no draw) after authorizeCollateralSplit. */
export function guardedCollateralSplit({ wallet, runtime, env, records, ledger, send }) {
  const sign = workerSigner({ address: wallet.address, runtime, env, records, ledger, send })
  return async (built) => {
    const fee = authorizeCollateralSplit({ built, wallet })
    return sign(built, { id: null, job: "collateral", fee, check: (units) => requireCheck(units.length === 0, "script in a plain transaction") })
  }
}
