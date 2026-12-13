// Shared by the chain reader, the service transaction builder and the worker.
// Injected dependencies only; nothing here opens a connection.
//
// Deployment manifest (the fields these adapters read; Preprod only):
//   { id, network: "preprod", magic: 1, manifestDigest, capabilities: [],
//     presetIds: ["1"], drawPolicy, factoryHash, factoryScriptCbor (Mesh form),
//     drawReferenceRef: "<txhash>#<ix>" (UTxO carrying the draw script),
//     settings: { policy, name, address } }
import { Address } from "@meshsdk/core-cst"
import { blake2b } from "@meshsdk/core-cst"
import { serializeData, collateral } from "@meshsdk/core"
import { context } from "../chain/plans.mjs"
import { fromMesh, toBech32 } from "../chain/decode.mjs"
import { parts, slots, slotStartMs } from "../chain/mesh.mjs"

export const refStr = r => `${r.txHash}#${r.outputIndex}`
export function parseRef(s) {
  const m = /^([0-9a-f]{64})#(\d+)$/.exec(s)
  if (!m) throw Error("bad ref")
  return { txHash: m[1], outputIndex: Number(m[2]) }
}
export const addressHex = bech32 => Address.fromBech32(bech32).toBytes()
export const addressBech32 = hex => Address.fromBytes(hex).toBech32()

/**
 * Value digest, as frozen in spec/steel-draw-api-v1.md: BLAKE2b-256 of the
 * UTF-8 compact JSON of the sorted [unit, decimalQuantity] pairs, lovelace
 * keyed "lovelace". Sorted by plain string order, as the web client does
 * (steel-draw-web/src/cardano.ts readUtxo), so "lovelace" sorts after the hex units.
 */
export function valueDigest(amount) {
  const rows = new Map([["lovelace", "0"]])
  for (const { unit, quantity } of amount) rows.set(unit, BigInt(quantity).toString())
  const pairs = [...rows].sort(([a], [b]) => (a < b ? -1 : 1))
  return blake2b.hash(Buffer.from(JSON.stringify(pairs), "utf8").toString("hex"), 32)
}

/** Checks the manifest once; every adapter starts here (fails closed off Preprod). */
export function checkedManifest(manifest) {
  const ctx = context(manifest)
  for (const k of ["id", "manifestDigest", "factoryScriptCbor", "drawReferenceRef"]) if (!manifest[k]) throw Error("manifest lacks " + k)
  return { ctx, drawAddress: toBech32({ script: ctx.policy }), factoryAddress: toBech32({ script: ctx.factory }) }
}

/** Mesh UTxO -> plan input that keeps the Mesh UTxO for building. */
export const classify = (u, ctx) => ({ ...fromMesh(u, ctx), mesh: u })

export const jsonSafe = x => JSON.parse(JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v)))

export class ScriptRejected extends Error {}

/**
 * Builds a plan, evaluates it, and rebuilds with the measured units (plus a
 * margin) so the fee reflects real execution. `evaluate(txCbor, extraUtxos)`
 * returns [{ tag: "spend"|"mint", index, mem, steps }] or throws ScriptRejected.
 * Each spend redeemer is matched to its plan spend through the input it spends
 * and its redeemer bytes; any disagreement stops the build.
 */
export async function buildEvaluated({ meshBuilder, evaluate, plan, scripts, payer, extraUtxos = [], margin = 1.1, rebuild = true }) {
  const { reserved, ...payment } = payer
  const build = units => {
    const list = parts(plan, scripts, units)
    if (reserved && plan.action !== "order") list.push(collateral({utxo:reserved}))
    return meshBuilder.build(list, {payer:payment})
  }
  const first = await build()
  if (!first.redeemers.length) return { built: first, mem: 0, steps: 0 }
  const measured = await evaluate(first.tx, extraUtxos)
  if (measured.length !== first.redeemers.length) throw Error("missing execution budget")
  const units = {}
  const tagOf = t => String(t).toLowerCase()
  for (const r of first.redeemers) {
    const tag = tagOf(r.tag)
    const m = measured.find(x => tagOf(x.tag) === tag && x.index === r.index)
    if (!m) throw Error("missing execution budget for " + r.tag + " " + r.index)
    const u = { mem: Math.ceil(m.mem * margin), steps: Math.ceil(m.steps * margin) }
    if (tag === "mint") units.mint = u
    else if (tag === "spend") {
      const input = first.inputs[r.index]
      const i = plan.spends.findIndex(s => s.utxo.ref.txHash === input.txHash && s.utxo.ref.outputIndex === input.outputIndex)
      if (i < 0 || serializeData(plan.spends[i].redeemer) !== r.data) throw Error("redeemer does not match its planned input")
      units["spend:" + i] = u
    } else throw Error("unexpected redeemer " + r.tag)
  }
  const built = rebuild ? await build(units) : first
  return { built, mem: measured.reduce((s, x) => s + x.mem, 0), steps: measured.reduce((s, x) => s + x.steps, 0) }
}

/** Intersect a plan's validity with the service's slot window (exact slot starts). */
export function withinWindow(plan, window) {
  const lo = slotStartMs(window.lowerSlot), hi = slotStartMs(window.upperSlotExclusive)
  const from = plan.validity.fromMs == null || plan.validity.fromMs < lo ? lo : plan.validity.fromMs
  const until = plan.validity.untilMs == null || plan.validity.untilMs > hi ? hi : plan.validity.untilMs
  const validity = { fromMs: from, untilMs: until }
  slots(validity) // throws wrong_phase on an empty window
  return { ...plan, validity }
}
