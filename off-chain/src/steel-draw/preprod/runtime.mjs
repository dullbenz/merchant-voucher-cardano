// Real Preprod only. No wallet credentials, web fixtures, synthetic clocks or provider fallback.
import { readFileSync } from "node:fs"
import { TxBuilder } from "@meshsdk/core"
import { resolveTxHash, Transaction } from "@meshsdk/core-cst"
import { openProvider, checkIdentity, ownerOnly, parseEnv } from "./connect.mjs"
import { loadManifest } from "../chain/manifest.mjs"
import { applyFamily } from "../chain/apply.mjs"
import { pin } from "../adapters/wire.mjs"
import { createChainReader } from "../adapters/chain-reader.mjs"
import { createTxBuilder } from "../adapters/tx-builder.mjs"
import { ScriptRejected, refStr } from "../adapters/common.mjs"
import { checkDeployment, manifestDigest } from "../service/manifest.ts"
import { ApiError } from "../service/errors.ts"
import { MAX_TIP_AGE_MS } from "../service/app.ts"
import { USER_ACTIONS } from "../service/schema.ts"
import { slotToPosix } from "../service/identity.ts"

export function requireCheck(condition, message) {
  if (!condition) throw Error(message)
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
  const { factory, draw } = applyFamily(blueprint, {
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
  requireCheck(
    m.confirmations?.length === 3 &&
      m.confirmations[1].txHash === m.bootstrapTx &&
      m.confirmations[2].txHash === m.drawReferenceRef.txHash,
    "setup record",
  )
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
    o && !o.consumed_by_tx && o.reference_script_hash === manifest.drawPolicy,
    "carrier unavailable",
  )
  await chain.scripts()
  const meshBuilder = new TxBuilder({ network: "preprod", provider })
  const evaluate = async (tx, extra = []) => {
    try {
      return budgets(await raw.evaluateTx(tx, extra))
    } catch {
      throw new ScriptRejected("Preprod evaluation unavailable or refused")
    }
  }
  const builder = createTxBuilder({ reader: chain, meshBuilder, evaluate, ApiError })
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
export function submitTransport(envFile) {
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
    } catch {}
    return { kind: "unknown", reason: "Follow the original transaction hash." }
  }
}
