// Runtime of one SealDraw V3 release on the network its deployment record
// names (mainnet or preprod): the pinned provider, the verified release, the
// chain reader and transaction builder over it, the final pre-submission
// check and the submit transport. Used by the participant service, the
// operator worker and the setup tools.
import { readFileSync } from "node:fs"
import { TxBuilder } from "@meshsdk/core"
import { resolveTxHash, Transaction } from "@meshsdk/core-cst"
import { openProvider, checkIdentity, ownerOnly, parseEnv } from "./connect.mjs"
import { cachedProvider } from "./cached-provider.mjs"
import { loadManifest, checkOperatorRecord, keyOf } from "../chain/manifest.mjs"
import { networkOf } from "../chain/abi.mjs"
import { applyFamily } from "../chain/apply.mjs"
import { PROVISIONAL_UNITS } from "../chain/mesh.mjs"
import { pin } from "../adapters/wire.mjs"
import { createChainReader } from "../adapters/chain-reader.mjs"
import { createTxBuilder } from "../adapters/tx-builder.mjs"
import { ScriptRejected, refStr, addressBech32 } from "../adapters/common.mjs"
import { checkDeployment } from "../service/manifest.ts"
import { ApiError } from "../service/errors.ts"
import { MAX_TIP_AGE_MS } from "../service/app.ts"
import { USER_ACTIONS } from "../service/schema.ts"
import { slotToPosix } from "../service/identity.ts"

/**
 * Whether a Blockfrost account record shows the stake credential registered.
 * `active` means registered AND delegated; the verifier is registered and
 * never delegated, so `registered` decides. `active` counts only when the
 * provider has no `registered` field (older Blockfrost).
 */
export function verifierRegistered(account) {
  if (typeof account?.registered === "boolean") return account.registered
  return account?.active === true
}
export function requireCheck(condition, message) {
  if (!condition) throw Error(message)
}
/**
 * The worker's collateral: one ADA-only output of exactly this amount at the
 * worker address. The worker picks one or splits one off its own funds; at
 * most this much is ever at risk if a script fails on chain.
 */
export const WORKER_COLLATERAL = 5_000_000n
/** A transaction confirmed at least this many blocks deep counts as settled for operator funding and setup. */
export const DEPTH = 3
/**
 * The worker's address: a key address on this network whose payment key
 * differs from the bootstrap and reference-script keys. Any funds at it are
 * the worker's; there is no seed, amount or expiry to configure.
 */
export function workerAddress(runtime, address) {
  const { manifest, net } = runtime
  requireCheck(typeof address === "string" && address.startsWith(net.addressPrefix), "worker address")
  const worker = keyOf(address, "worker address", net)
  requireCheck(
    worker !== keyOf(manifest.bootstrapAddress, "bootstrapAddress", net) &&
      worker !== keyOf(manifest.referenceAddress, "referenceAddress", net),
    "worker key must differ from the bootstrap and reference-script keys",
  )
  return address
}
/**
 * The deployment record at `path`, accepted only if its public manifest
 * hashes to `digest` (the independently configured pin) and re-applying the
 * blueprint gives exactly its script hashes and addresses.
 */
export function readRelease(path, digest, blueprint) {
  const m = loadManifest(path)
  requireCheck(/^[0-9a-f]{64}$/.test(digest) && pin(m) === digest && m.manifestDigest === digest, "release digest")
  const { factory, draw, verifier } = applyFamily(blueprint, {
    bootstrapRef: m.parameters.bootstrapRef,
    settingsPolicy: m.settings.policy,
    settingsName: m.settings.name,
    network: m.network,
    timing: m.timing,
  })
  requireCheck(
    factory.hash === m.factoryHash &&
      factory.address === m.factoryAddress &&
      draw.policy === m.drawPolicy &&
      draw.address === m.drawAddress &&
      verifier.hash === m.verifierHash,
    "applied family",
  )
  try {
    checkOperatorRecord(m)
  } catch (e) {
    throw Error("setup record: " + e.message)
  }
  return { ...m, verifierReward: verifier.reward, capabilities: [...USER_ACTIONS] }
}
export function verifyTip(tip, network) {
  const seconds = Number(slotToPosix(BigInt(tip.slot), network))
  requireCheck(
    seconds === tip.time &&
      Date.now() - seconds * 1000 <= MAX_TIP_AGE_MS &&
      seconds * 1000 <= Date.now() + 5000,
    "unexpected chain time",
  )
}
/** Ledger redeemer tags, in RedeemerTag order (spend 0, mint 1, cert 2, reward 3). */
export const TAGS = Object.freeze(["spend", "mint", "cert", "reward"])
const tagName = t => (t === "withdraw" ? "reward" : t)
export function budgets(rows) {
  requireCheck(Array.isArray(rows) && rows.length > 0, "missing evaluation")
  const seen = new Set()
  return rows.map(({ tag, index, budget }) => {
    tag = tagName(String(tag).toLowerCase())
    requireCheck(
      TAGS.includes(tag) && Number.isSafeInteger(index) && index >= 0 && !seen.has(tag + index),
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

/** Both reference-script outputs of the release. */
const referenceRefs = (manifest) => [refStr(manifest.drawReferenceRef), refStr(manifest.verifierReferenceRef)]

// The reference scripts are read-only for the lifetime of the release. A
// separate address is not enough if a participant's wallet happens to hold
// the same payment credential, so that key may never act as a participant.
export function protectReferences(manifest, builder, net) {
  const locked = referenceRefs(manifest)
  const key = keyOf(manifest.referenceAddress, "reference address", net)
  return {
    ...builder,
    async build(req) {
      const { changeHex, receiveHex, utxoRefs, collateralRefs } = req.wallet
      if (
        [...utxoRefs, ...collateralRefs].some((r) => locked.includes(r)) ||
        [changeHex, receiveHex].some((hex) => keyOf(addressBech32(hex), "wallet address", net) === key)
      )
        throw new ApiError("wrong_account", "Use a separate participant account in your wallet.")
      return builder.build(req)
    },
  }
}

// The builder resolves candidate inputs separately from script references.
// Check every payment key, including additional addresses in a multi-address wallet.
function checkParticipantKeys(manifest, refs, live, net) {
  const key = keyOf(manifest.referenceAddress, "reference address", net)
  for (const ref of refs) {
    const hex = live.get(ref)?.addressHex
    if (hex && /^(00|20|40|60)/.test(hex) && hex.slice(2, 58) === key)
      throw new ApiError("wrong_account", "Use a separate participant account in your wallet.")
  }
}
export function participantReader(manifest, chain, net) {
  return {
    ...chain,
    async resolveRefs(refs) {
      const live = await chain.resolveRefs(refs)
      checkParticipantKeys(manifest, refs, live, net)
      return live
    },
  }
}
export function checkReferenceInputs(manifest, body, live, net) {
  const used = [...body.inputs().values(), ...(body.collateral()?.values() ?? [])]
  const refs = used.map((i) => i.transactionId() + "#" + i.index())
  const key = keyOf(manifest.referenceAddress, "reference address", net)
  const locked = referenceRefs(manifest)
  requireCheck(
    !refs.some((r) => locked.includes(r)) &&
      !body.requiredSigners()?.values().some((signer) => signer.toCore() === key),
    "the reference scripts can only be reference inputs",
  )
  checkParticipantKeys(manifest, refs, live, net)
}

/** Blockfrost reads as the adapters need them: a spent-status field on every UTxO list, 404 as null for transactions. */
function strictProvider(raw) {
  return new Proxy(raw, {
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
}

export async function connectRuntime({ envFile, manifestPath, digest, blueprintPath, cache = false }) {
  const manifest = readRelease(manifestPath, digest, JSON.parse(readFileSync(blueprintPath, "utf8")))
  const net = networkOf(manifest.network)
  const { provider: raw } = openProvider(envFile, net.name)
  const { tip } = await checkIdentity(raw, net.name)
  verifyTip(tip, net.name)
  for (const item of manifest.confirmations) {
    const tx = await raw.get("txs/" + item.txHash)
    requireCheck(
      tx.valid_contract === true &&
        tx.block === item.block &&
        Number(tx.block_height) === item.height &&
        String(tx.slot) === String(item.slot) &&
        tip.height - item.height >= DEPTH - 1,
      "setup depth or block",
    )
  }
  // The service caches public reads (host/cached-provider.mjs); the worker never does.
  const provider = cache ? cachedProvider(strictProvider(raw)) : strictProvider(raw)
  const chain = createChainReader({ manifest, provider })
  const dep = await chain.deployment()
  requireCheck(checkDeployment(dep, digest).ok && dep.settingsRef, "unverified deployment")
  // Both reference scripts are live at the reference address with the right hash.
  for (const [r, hash] of [[manifest.drawReferenceRef, manifest.drawPolicy], [manifest.verifierReferenceRef, manifest.verifierHash]]) {
    const outputs = await provider.get("txs/" + r.txHash + "/utxos")
    const o = outputs?.outputs.find((v) => v.output_index === r.outputIndex)
    requireCheck(
      o && !o.consumed_by_tx && o.reference_script_hash === hash && o.address === manifest.referenceAddress,
      "reference script unavailable",
    )
  }
  // Without a registered verifier credential no draw could be verified.
  const account = await provider.get("accounts/" + manifest.verifierReward)
  requireCheck(verifierRegistered(account), "verifier credential not registered")
  await chain.scripts()
  const meshBuilder = new TxBuilder({ network: net.name, provider })
  const evaluate = async (tx, extra = []) => {
    try {
      return budgets(await raw.evaluateTx(tx, extra))
    } catch (cause) {
      throw new ScriptRejected("evaluation unavailable or refused", { cause })
    }
  }
  const builder = protectReferences(
    manifest,
    createTxBuilder({ reader: participantReader(manifest, chain, net), meshBuilder, evaluate, ApiError }),
    net,
  )
  return { chain, provider, manifest, net, dep, tip, meshBuilder, evaluate, builder }
}

/** A participant transaction's network fee may not exceed this (2 ADA, as the service's cap). */
export const MAX_PARTICIPANT_FEE = 2_000_000n

// Require the final serialized transaction to fit every redeemer budget and
// the project ceiling (PROVISIONAL_UNITS, about half of the network's limit).
// `maxFee` defaults to the participant cap; the worker passes its own per-action cap.
export async function verifyFinal(runtime, cbor, hash, { maxFee = MAX_PARTICIPANT_FEE } = {}) {
  const tx = Transaction.fromCbor(cbor),
    body = tx.body()
  requireCheck(
    resolveTxHash(cbor) === hash && tx.isValid() && cbor.length / 2 <= 16384 && body.fee() <= BigInt(maxFee),
    "body or fee",
  )
  const { tip } = await checkIdentity(runtime.provider, runtime.net.name)
  verifyTip(tip, runtime.net.name)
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
  checkReferenceInputs(runtime.manifest, body, live, runtime.net)
  const redeemers = tx.witnessSet().redeemers()?.values() ?? []
  if (!redeemers.length) return []
  const measured = await runtime.evaluate(cbor)
  requireCheck(measured.length === redeemers.length, "incomplete evaluation")
  let mem = 0n,
    steps = 0n
  for (const r of redeemers) {
    const b = r.exUnits(),
      m = measured.find((x) => x.tag === TAGS[r.tag()] && x.index === Number(r.index()))
    requireCheck(
      m && BigInt(m.mem) <= b.mem() && BigInt(m.steps) <= b.steps(),
      "insufficient declared budget",
    )
    mem += b.mem()
    steps += b.steps()
  }
  requireCheck(mem <= BigInt(PROVISIONAL_UNITS.mem) && steps <= BigInt(PROVISIONAL_UNITS.steps), "project ceiling")
  return measured
}

// Only the service and the worker submit; setup never does. A transport
// exception, another status, or a different hash cannot prove rejection.
export function submitTransport(envFile, network, onUnknown = () => {}) {
  ownerOnly(envFile)
  const env = parseEnv(readFileSync(envFile, "utf8")),
    key = env.DEMETER_API_KEY
  const net = networkOf(network)
  requireCheck(env.CARDANO_NETWORK === net.name && /^[A-Za-z0-9_-]{8,}$/.test(key ?? ""), "provider")
  const endpoint = "https://" + key + ".cardano-" + net.name + ".blockfrost-m1.demeter.run/api/v0/tx/submit"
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
      const error = new Error(res.ok ? "Unexpected transaction hash in submit response" : "submit returned HTTP " + res.status)
      error.status = res.status
      onUnknown(error, hash)
    } catch (error) { onUnknown(error, hash) }
    return { kind: "unknown", reason: "Follow the original transaction hash." }
  }
}
