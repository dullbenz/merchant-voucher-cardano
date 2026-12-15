// Real Preprod only. No wallet credentials, web fixtures, synthetic clocks or provider fallback.
import { readFileSync } from "node:fs"
import { TxBuilder } from "@meshsdk/core"
import { resolveTxHash, Transaction } from "@meshsdk/core-cst"
import { openProvider, checkIdentity, ownerOnly, parseEnv } from "./connect.mjs"
import { assertFreshFunding, loadManifest, checkOperatorRecord, keyOf } from "../chain/manifest.mjs"
import { applyFamily, applyFamilyV2 } from "../chain/apply.mjs"
import { releaseOf } from "../chain/plans.mjs"
import { pin } from "../adapters/wire.mjs"
import { createChainReader } from "../adapters/chain-reader.mjs"
import { createTxBuilder } from "../adapters/tx-builder.mjs"
import { ScriptRejected, refStr, addressBech32 } from "../adapters/common.mjs"
import { checkDeployment, manifestDigest } from "../service/manifest.ts"
import { ApiError } from "../service/errors.ts"
import { MAX_TIP_AGE_MS } from "../service/app.ts"
import { USER_ACTIONS } from "../service/schema.ts"
import { slotToPosix } from "../service/identity.ts"

export function requireCheck(condition, message) {
  if (!condition) throw Error(message)
}
/**
 * The worker's operating seed: exactly 75 tADA by default; SD_WORKER_SEED_LOVELACE
 * opts into an exact larger seed (S0 worker-all). There is no policy ceiling: the
 * amount is whatever the owner authorized and the chain confirmed. The only upper
 * bound is the protocol's: no output can hold more than the total lovelace supply.
 */
export const WORKER_SEED_DEFAULT = 75_000_000n
/** Ledger bound (45 billion ADA total supply); also fits a CBOR uint64. Not a funding policy. */
export const MAX_LOVELACE = 45_000_000_000_000_000n
export function workerSeedLovelace(env) {
  const v = env.SD_WORKER_SEED_LOVELACE
  if (v === undefined || v === "") return String(WORKER_SEED_DEFAULT)
  requireCheck(/^[1-9][0-9]{0,16}$/.test(v) && BigInt(v) >= WORKER_SEED_DEFAULT && BigInt(v) <= MAX_LOVELACE, "worker seed amount")
  return v
}
// Split funding requires an explicit worker address. Check each transaction independently.
// Detect missing configuration before fetching anything. Do not infer the worker from bootstrap indices.
export async function workerFunding(runtime, env, prior = []) {
  const { provider, tip, manifest } = runtime
  const seed = env.SD_WORKER_SEED_REF,
    reserved = env.SD_WORKER_COLLATERAL_REF
  const ref = /^[0-9a-f]{64}#(?:0|[1-9][0-9]{0,4})$/
  requireCheck(
    typeof seed === "string" &&
      typeof reserved === "string" &&
      ref.test(seed) &&
      ref.test(reserved) &&
      seed !== reserved,
    "worker funding references required",
  )
  const [txHash, i] = seed.split("#")
  const [other, j] = reserved.split("#")
  assertFreshFunding(txHash)
  assertFreshFunding(other)
  const boot = refStr(manifest.parameters.bootstrapRef)
  requireCheck(
    seed !== boot && reserved !== boot && (other === txHash || !!env.SD_WORKER_ADDRESS),
    "worker funding must be separate from bootstrap",
  )
  async function output(hash, index, quantity) {
    const info = await provider.get("txs/" + hash)
    requireCheck(
      info?.valid_contract === true &&
        Number.isSafeInteger(info.block_height) &&
        info.block_height > 0 &&
        tip.height - info.block_height >= 2,
      "worker funding depth",
    )
    const tx = await provider.get("txs/" + hash + "/utxos")
    const found = tx?.outputs?.filter((o) => o.output_index === Number(index))
    const o = found?.[0]
    requireCheck(
      found?.length === 1 &&
        o.address?.startsWith("addr_test1") &&
        !o.collateral &&
        !o.inline_datum &&
        !o.data_hash &&
        !o.reference_script_hash &&
        o.amount?.length === 1 &&
        o.amount[0].unit === "lovelace" &&
        o.amount[0].quantity === quantity,
      "wrong worker funding output",
    )
    return o
  }
  // The seed must equal the approved amount exactly: never "at least".
  const seedLovelace = workerSeedLovelace(env)
  const initial = await output(txHash, i, seedLovelace),
    collateral = await output(other, j, "5000000")
  requireCheck(
    initial.address === collateral.address &&
      (other === txHash || initial.address === env.SD_WORKER_ADDRESS) &&
      collateral.consumed_by_tx === null &&
      (initial.consumed_by_tx === null || prior.some((r) => r.hash === initial.consumed_by_tx)),
    "worker funding changed",
  )
  // The worker key must control neither the bootstrap reserve nor the reference script.
  const worker = keyOf(initial.address, "worker address")
  requireCheck(
    worker !== keyOf(manifest.bootstrapAddress, "bootstrapAddress") &&
      worker !== keyOf(manifest.drawReferenceAddress, "drawReferenceAddress"),
    "worker key must differ from the bootstrap and carrier keys",
  )
  return { seed, reserved, address: initial.address, seedLovelace }
}
export function readRelease(path, digest, blueprint) {
  const m = loadManifest(path)
  requireCheck(
    /^[0-9a-f]{64}$/.test(digest) &&
      pin(m) === digest &&
      manifestDigest(m.v1) === digest &&
      m.manifestDigest === digest,
    "release digest",
  )
  // The family is the one the pinned manifest names (its blueprint titles):
  // the pilot's for release 1, V2's for release 2. Never the other.
  const apply = releaseOf(m) === 2 ? applyFamilyV2 : applyFamily
  const { factory, draw } = apply(blueprint, {
    ...m.parameters,
    settingsPolicy: m.settings.policy,
    settingsName: m.settings.name,
    magic: m.magic,
  })
  requireCheck(
    factory.hash === m.factoryHash &&
      factory.code === m.factoryScriptCbor &&
      factory.address === m.factoryAddress &&
      draw.policy === m.drawPolicy &&
      draw.address === m.drawAddress,
    "applied family",
  )
  try {
    checkOperatorRecord(m)
  } catch (e) {
    throw Error("setup record: " + e.message)
  }
  return { ...m, capabilities: [...USER_ACTIONS] }
}
export function verifyTip(tip) {
  const seconds = Number(slotToPosix(BigInt(tip.slot)))
  requireCheck(
    seconds === tip.time &&
      Date.now() - seconds * 1000 <= MAX_TIP_AGE_MS &&
      seconds * 1000 <= Date.now() + 5000,
    "unexpected chain time",
  )
}
export function budgets(rows) {
  requireCheck(Array.isArray(rows) && rows.length > 0, "missing evaluation")
  const seen = new Set()
  return rows.map(({ tag, index, budget }) => {
    tag = String(tag).toLowerCase()
    requireCheck(
      ["spend", "mint"].includes(tag) && Number.isSafeInteger(index) && index >= 0 && !seen.has(tag + index),
      "unexpected evaluation",
    )
    seen.add(tag + index)
    const { mem, steps } = budget
    requireCheck(
      [mem, steps].every((n) => Number.isSafeInteger(n) && n > 0),
      "invalid execution units",
    )
    return { tag, index, mem, steps }
  })
}

// The carrier is read-only for the lifetime of the pilot. A separate address
// is not enough if a Lace account happens to hold the same payment credential.
export function protectCarrier(manifest, builder) {
  const locked = refStr(manifest.drawReferenceRef)
  const key = keyOf(manifest.drawReferenceAddress, "carrier address")
  return {
    ...builder,
    async build(req) {
      const { changeHex, receiveHex, utxoRefs, collateralRefs } = req.wallet
      if (
        [...utxoRefs, ...collateralRefs].includes(locked) ||
        [changeHex, receiveHex].some((hex) => keyOf(addressBech32(hex), "wallet address") === key)
      )
        throw new ApiError("wrong_account", "Use a separate participant account in Lace.")
      return builder.build(req)
    },
  }
}

// The builder resolves candidate inputs separately from script references.
// Check every payment key, including additional addresses in a multi-address wallet.
function checkParticipantKeys(manifest, refs, live) {
  const key = keyOf(manifest.drawReferenceAddress, "carrier address")
  for (const ref of refs) {
    const hex = live.get(ref)?.addressHex
    if (hex && /^(00|20|40|60)/.test(hex) && hex.slice(2, 58) === key)
      throw new ApiError("wrong_account", "Use a separate participant account in Lace.")
  }
}
export function participantReader(manifest, chain) {
  return {
    ...chain,
    async resolveRefs(refs) {
      const live = await chain.resolveRefs(refs)
      checkParticipantKeys(manifest, refs, live)
      return live
    },
  }
}
export function checkCarrierInputs(manifest, body, live) {
  const used = [...body.inputs().values(), ...(body.collateral()?.values() ?? [])]
  const refs = used.map((i) => i.transactionId() + "#" + i.index())
  const key = keyOf(manifest.drawReferenceAddress, "carrier address")
  requireCheck(
    !refs.includes(refStr(manifest.drawReferenceRef)) &&
      !body.requiredSigners()?.values().some((signer) => signer.toCore() === key),
    "the carrier can only be a reference input",
  )
  checkParticipantKeys(manifest, refs, live)
}

export async function connectRuntime({ envFile, manifestPath, digest, blueprintPath }) {
  const manifest = readRelease(manifestPath, digest, JSON.parse(readFileSync(blueprintPath, "utf8")))
  const { provider: raw } = openProvider(envFile)
  const { tip } = await checkIdentity(raw)
  verifyTip(tip)
  for (const item of manifest.confirmations) {
    requireCheck(/^[0-9a-f]{64}$/.test(item.txHash) && item.depthAtVerify >= 3, "confirmation record")
    const tx = await raw.get("txs/" + item.txHash)
    requireCheck(
      tx.valid_contract === true &&
        tx.block === item.block &&
        Number(tx.block_height) === item.height &&
        String(tx.slot) === String(item.slot) &&
        tip.height - item.height >= 2,
      "setup depth or block",
    )
  }
  const provider = new Proxy(raw, {
    get(target, key) {
      if (key !== "get") return target[key]
      return async (path) => {
        try {
          const result = await target.get(path)
          if (path.endsWith("/utxos")) {
            requireCheck(
              Array.isArray(result?.outputs) &&
                result.outputs.every(
                  (o) =>
                    o.consumed_by_tx === null ||
                    (typeof o.consumed_by_tx === "string" && /^[a-f0-9]{64}$/.test(o.consumed_by_tx)),
                ),
              "missing live status",
            )
          }
          return result
        } catch (e) {
          if (/^txs\/[a-f0-9]{64}(\/utxos)?$/.test(path) && (e.status === 404 || /\b404\b/.test(e.message)))
            return null
          throw e
        }
      }
    },
  })
  const chain = createChainReader({ manifest, provider })
  const dep = await chain.deployment()
  requireCheck(checkDeployment(dep, digest).ok && dep.settingsRef, "unverified deployment")
  const carrier = manifest.drawReferenceRef
  const outputs = await provider.get("txs/" + carrier.txHash + "/utxos")
  const o = outputs.outputs.find((v) => v.output_index === carrier.outputIndex)
  requireCheck(
    o &&
      !o.consumed_by_tx &&
      o.reference_script_hash === manifest.drawPolicy &&
      o.address === manifest.drawReferenceAddress,
    "carrier unavailable",
  )
  await chain.scripts()
  const meshBuilder = new TxBuilder({ network: "preprod", provider })
  const evaluate = async (tx, extra = []) => {
    try {
      return budgets(await raw.evaluateTx(tx, extra))
    } catch (cause) {
      throw new ScriptRejected("Preprod evaluation unavailable or refused", { cause })
    }
  }
  const builder = protectCarrier(
    manifest,
    createTxBuilder({ reader: participantReader(manifest, chain), meshBuilder, evaluate, ApiError }),
  )
  return { chain, provider, manifest, dep, tip, meshBuilder, evaluate, builder }
}

// Require the final serialized transaction to fit every redeemer budget.
export async function verifyFinal(runtime, cbor, hash) {
  const tx = Transaction.fromCbor(cbor),
    body = tx.body()
  requireCheck(
    resolveTxHash(cbor) === hash && tx.isValid() && cbor.length / 2 <= 16384 && body.fee() <= 2000000n,
    "body or fee",
  )
  const { tip } = await checkIdentity(runtime.provider)
  verifyTip(tip)
  const slot = BigInt(tip.slot)
  requireCheck(
    body.ttl() != null && slot < body.ttl() && (body.validityStartInterval() ?? 0n) <= slot,
    "outside validity",
  )
  const inputs = [
    ...body.inputs().values(),
    ...(body.collateral()?.values() ?? []),
    ...(body.referenceInputs()?.values() ?? []),
  ]
  const refs = inputs.map((i) => refStr({ txHash: i.transactionId(), outputIndex: i.index() }))
  const live = await runtime.chain.resolveRefs(refs)
  requireCheck(
    refs.every((ref) => live.get(ref)),
    "spent or unavailable input",
  )
  checkCarrierInputs(runtime.manifest, body, live)
  const redeemers = tx.witnessSet().redeemers()?.values() ?? []
  if (!redeemers.length) return []
  const measured = await runtime.evaluate(cbor)
  requireCheck(measured.length === redeemers.length, "incomplete evaluation")
  let mem = 0n,
    steps = 0n
  for (const r of redeemers) {
    const b = r.exUnits(),
      m = measured.find((x) => x.tag === ["spend", "mint"][r.tag()] && x.index === Number(r.index()))
    requireCheck(
      m && BigInt(m.mem) <= b.mem() && BigInt(m.steps) <= b.steps(),
      "insufficient declared budget",
    )
    mem += b.mem()
    steps += b.steps()
  }
  requireCheck(mem <= 4950000n && steps <= 3000000000n, "project ceiling")
  return measured
}

// Only called by the explicit canary modes, never by the setup or smoke commands.
// A transport exception, other status, or different hash cannot prove rejection.
export function submitTransport(envFile, onUnknown = () => {}) {
  ownerOnly(envFile)
  const env = parseEnv(readFileSync(envFile, "utf8")),
    key = env.DEMETER_API_KEY
  requireCheck(env.CARDANO_NETWORK === "preprod" && /^[A-Za-z0-9_-]{8,}$/.test(key ?? ""), "provider")
  const endpoint = "https://" + key + ".cardano-preprod.blockfrost-m1.demeter.run/api/v0/tx/submit"
  return async (cbor, hash) => {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/cbor" },
        body: Buffer.from(cbor, "hex"),
        signal: AbortSignal.timeout(30000),
        redirect: "error",
      })
      if (res.ok && (await res.json()) === hash) return { kind: "accepted" }
      const error = new Error(res.ok ? "Unexpected transaction hash in submit response" : "Preprod submit returned HTTP " + res.status)
      error.status = res.status
      onUnknown(error, hash)
    } catch (error) { onUnknown(error, hash) }
    return { kind: "unknown", reason: "Follow the original transaction hash." }
  }
}
