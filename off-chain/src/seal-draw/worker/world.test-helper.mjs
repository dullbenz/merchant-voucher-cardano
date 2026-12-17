// Offline V3 test world for the worker: an in-memory provider holding
// Mesh-shaped UTxOs, the real compiled (unapplied) V3 blueprint scripts as
// reference scripts, and a real MeshJS TxBuilder with Mesh's default protocol
// parameters and no evaluator. Nothing touches a network. Used only by
// *.test.ts files.
import { readFileSync, existsSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { TxBuilder, serializeData, resolveScriptRef, applyCborEncoding } from "@meshsdk/core"
import { DEFAULT_PROTOCOL_PARAMETERS, DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST } from "@meshsdk/common"
import * as A from "../chain/abi.mjs"
import { toBech32 } from "../chain/decode.mjs"
import { IDENTITIES } from "../host/connect.mjs"

const here = dirname(fileURLToPath(import.meta.url))
export const BLUEPRINT = resolve(here, "../../../../blueprint/plutus.json")
export const hasBlueprint = (() => {
  if (!existsSync(BLUEPRINT)) return false
  const titles = JSON.parse(readFileSync(BLUEPRINT, "utf8")).validators.map(v => v.title)
  return titles.includes("seal_draw_verifier.seal_draw_verifier.withdraw")
})()
export const NET = A.NETWORKS.preprod
export const T0 = 1_800_000_000_000n
/** Short VDF for tests: proving takes well under a second. */
export const TEST_ITERATIONS = 1000n
export const ref = (n, ix = 0) => ({ txHash: n.toString(16).padStart(64, "0"), outputIndex: ix })
const addr = a => toBech32(a, NET)

export function scripts() {
  const bp = JSON.parse(readFileSync(BLUEPRINT, "utf8"))
  const v = t => bp.validators.find(x => x.title === t)
  const draw = v("seal_draw.seal_draw.mint"), factory = v("seal_draw_factory.seal_draw_factory.mint"), verifier = v("seal_draw_verifier.seal_draw_verifier.withdraw")
  return {
    drawPolicy: draw.hash, drawCode: applyCborEncoding(draw.compiledCode),
    factoryHash: factory.hash,
    verifierHash: verifier.hash, verifierCode: applyCborEncoding(verifier.compiledCode),
  }
}

export const SETTINGS = { policy: "5e".repeat(28), name: "73657474696e6773" }

export function manifest(s, over = {}) {
  return {
    schema: "sealdraw/deployment/v3", status: "deployed",
    id: `sealdraw-preprod-${s.factoryHash.slice(0, 16)}`, network: "preprod", magic: 1, manifestDigest: "d1".repeat(32), capabilities: [],
    release: { blueprintTitles: { draw: "seal_draw.seal_draw", factory: "seal_draw_factory.seal_draw_factory", verifier: "seal_draw_verifier.seal_draw_verifier" } },
    // W = 1,000 s at 1 squaring/s: sales of W or longer have T = TEST_ITERATIONS.
    timing: { sealMs: "1000000", settleMs: "21600000", rate: "1" },
    drawPolicy: s.drawPolicy, factoryHash: s.factoryHash, verifierHash: s.verifierHash,
    drawAddress: addr({ script: s.drawPolicy }), factoryAddress: addr({ script: s.factoryHash }),
    drawReferenceRef: ref(3), verifierReferenceRef: ref(4),
    referenceAddress: addr({ key: "aa".repeat(28) }), bootstrapAddress: addr({ key: "bb".repeat(28) }),
    parameters: { bootstrapRef: ref(2) },
    settings: { ...SETTINGS, address: addr({ script: SETTINGS.policy }) },
    ...over,
  }
}

const amount = (lovelace, assets = {}) => [{ unit: "lovelace", quantity: String(lovelace) }, ...Object.entries(assets).map(([unit, q]) => ({ unit, quantity: String(q) }))]

/** contracts-library SettingsDatum with the given params (not paused, 10 min .. 30 days, 1 ADA minimum). */
export const settingsDatum = ({ paused = false, minSaleMs = 600_000n, maxSaleMs = 2_592_000_000n, minPrice = 1_000_000n } = {}) =>
  A.C(A.C(A.C(A.bool(paused), minSaleMs, maxSaleMs, minPrice)), A.none, A.none)

export function world(s) {
  const utxos = new Map(), spent = new Set(), txs = new Map()
  let n = 1000
  const key = r => `${r.txHash}#${r.outputIndex}`
  const put = (r, address, lovelace, assets = {}, datum = null, scriptRef) => {
    const u = { input: { txHash: r.txHash, outputIndex: r.outputIndex }, output: { address, amount: amount(lovelace, assets), ...(datum && { plutusData: serializeData(datum) }), ...(scriptRef && { scriptRef }) } }
    utxos.set(key(r), u)
    return u
  }
  // Applies a plan's effect: spends its inputs and adds its outputs as UTxOs.
  const apply = plan => {
    const id = ref(n++)
    for (const sp of plan.spends) spent.add(key(sp.utxo.ref))
    plan.outputs.forEach((o, i) => put({ txHash: id.txHash, outputIndex: i }, addr(o.address), o.lovelace, o.assets, o.datum))
    return id
  }
  const pinned = IDENTITIES.preprod.block
  let tip = { slot: 200_000_000, height: 6_000_000, hash: "ee".repeat(32) }
  const provider = {
    calls: [],
    async fetchAddressUTxOs(a) { this.calls.push("addr"); return [...utxos.entries()].filter(([k, u]) => !spent.has(k) && u.output.address === a).map(([, u]) => u) },
    async fetchUTxOs(h, i) { return [...utxos.entries()].filter(([k, u]) => !spent.has(k) && u.input.txHash === h && (i === undefined || u.input.outputIndex === i)).map(([, u]) => u) },
    async get(path) {
      if (path === "genesis") return { network_magic: 1, system_start: 1654041600 }
      if (path === "blocks/" + pinned.height) return { height: pinned.height, hash: pinned.hash }
      if (path === "blocks/latest") return tip
      let m = /^txs\/([0-9a-f]{64})\/utxos$/.exec(path)
      if (m) {
        const outs = [...utxos.values()].filter(u => u.input.txHash === m[1])
        return outs.length ? { outputs: outs.map(u => ({ address: u.output.address, amount: u.output.amount, output_index: u.input.outputIndex, inline_datum: u.output.plutusData ?? null, consumed_by_tx: spent.has(key(u.input)) ? "ab".repeat(32) : null })) } : null
      }
      m = /^txs\/([0-9a-f]{64})$/.exec(path)
      if (m) return txs.get(m[1]) ?? null
      throw Error("https://provider.example/secret-key-123 unexpected " + path)
    },
  }
  put(ref(3), addr({ key: "aa".repeat(28) }), 70_000_000n, {}, null, resolveScriptRef({ code: s.drawCode, version: "V3" }))
  put(ref(4), addr({ key: "aa".repeat(28) }), 40_000_000n, {}, null, resolveScriptRef({ code: s.verifierCode, version: "V3" }))
  put(ref(8), addr({ script: SETTINGS.policy }), 5_000_000n, { [SETTINGS.policy + SETTINGS.name]: 1n }, settingsDatum())
  return { utxos, spent, txs, provider, put, apply, setTip: t => { tip = { ...tip, ...t } }, key }
}

export const meshBuilder = (params = DEFAULT_PROTOCOL_PARAMETERS) => new TxBuilder({ network: "preprod", params, costModels: [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST], evaluator: null })


/** Fake evaluator: a fixed budget per redeemer (or a rejection). Never a chain. */
export function fakeEvaluate(per = { mem: 500_000, steps: 200_000_000 }, rejected = false) {
  return async txCbor => {
    if (rejected) { const { ScriptRejected } = await import("../adapters/common.mjs"); throw new ScriptRejected("validator failed") }
    return fakeEvaluate.redeemersOf(txCbor).map(r => ({ ...r, ...(typeof per === "function" ? per(r) : per) }))
  }
}
// Redeemer (tag, index) pairs of a built transaction, read from the builder's last result.
fakeEvaluate.lastBuilt = null
fakeEvaluate.redeemersOf = () => (fakeEvaluate.lastBuilt?.redeemers ?? []).map(r => ({ tag: r.tag, index: r.index }))

/** Wraps a Mesh builder so the fake evaluator can see the redeemers it produced. */
export function tracking(builder) {
  return { build: async (parts, opts) => { const b = await builder.build(parts, opts); fakeEvaluate.lastBuilt = b; return b } }
}
