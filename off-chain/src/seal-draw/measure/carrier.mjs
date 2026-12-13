// Offline size check: builds (never signs or submits) the reference-script
// carrier for the applied draw script and the inline-factory bootstrap, with
// Mesh's default protocol parameters (16,384-byte limit) and a synthetic
// payer snapshot. Prints sizes as JSON. No provider, no network.
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { TxBuilder, output, DEFAULT_PROTOCOL_PARAMETERS, DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST } from "@meshsdk/core"
import { applyFamily } from "../chain/apply.mjs"
import { toBech32 } from "../chain/decode.mjs"

const here = new URL(".", import.meta.url).pathname
const blueprint = JSON.parse(readFileSync(resolve(here, "../../../../blueprint/plutus.json"), "utf8"))
const fam = applyFamily(blueprint, { bootstrapRef: { txHash: "ab".repeat(32), outputIndex: 0 }, settingsPolicy: "5e".repeat(28), settingsName: "73657474696e6773", magic: 1 })
const builder = new TxBuilder({ network: "preprod", params: DEFAULT_PROTOCOL_PARAMETERS, costModels: [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST], evaluator: null })
const payerAddr = toBech32({ key: "c1".repeat(28), stake: "c2".repeat(28) })
const utxo = (i, lovelace) => ({ input: { txHash: i.toString(16).padStart(64, "0"), outputIndex: 0 }, output: { address: payerAddr, amount: [{ unit: "lovelace", quantity: String(lovelace) }] } })
const payer = { changeAddress: payerAddr, utxos: [utxo(1, 200_000_000), utxo(2, 50_000_000)] }
// Carrier: the applied draw script as an output's reference script, at an unspendable-by-design holder (a key address here; the manifest names the real one).
const built = await builder.build([output({ address: payerAddr, value: { lovelace: 70_000_000n }, scriptRef: { code: fam.draw.code, version: "V3" } })], { payer })
const size = (built.tx ?? built.signedTx).length / 2
console.log(JSON.stringify({ evidence: "offline Mesh build, default params, synthetic payer; unsigned body + empty witnesses", drawScriptBytes: fam.draw.bytes, factoryScriptBytes: fam.factory.bytes, carrierTxBytes: size, carrierWithOneVkeyWitness: size + 104, maxTxSize: DEFAULT_PROTOCOL_PARAMETERS.maxTxSize, fee: String(built.fee ?? "") }, null, 1))

// Create and Fill bodies from the real plans and the Mesh adapter (units provisional, not evaluated).
const { resolveScriptRef } = await import("@meshsdk/core")
const A = await import("../chain/abi.mjs")
const P = await import("../chain/plans.mjs")
const { parts } = await import("../chain/mesh.mjs")
const ctx = P.context({ network: "preprod", magic: 1, drawPolicy: fam.draw.policy, factoryHash: fam.factory.hash })
const creator = { key: "c1".repeat(28), stake: "c2".repeat(28) }
const ref = n => ({ txHash: n.toString(16).padStart(64, "0"), outputIndex: 0 })
const mesh = (r, address, amount, extra = {}) => ({ input: r, output: { address: toBech32(address), amount: Object.entries(amount).map(([unit, q]) => ({ unit, quantity: String(q) })), ...extra } })
const reference = mesh(ref(30), creator, { lovelace: 70_000_000 }, { scriptRef: resolveScriptRef({ code: fam.draw.code, version: "V3" }) })
const scripts = { draw: { reference }, factory: { code: fam.factory.code } }
const now = BigInt(Date.UTC(2026, 11, 13, 12))
const state = { drawPolicy: ctx.policy, preset: 1n, remaining: 8n, admissionsEnd: now + 604_800_000n }
const facAssets = { [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n }
const { serializeData } = await import("@meshsdk/core")
const factory = { ref: ref(7), address: { script: ctx.factory }, lovelace: 2_000_000n, assets: facAssets, datum: state, mesh: mesh(ref(7), { script: ctx.factory }, { lovelace: 2_000_000, ...facAssets }, { plutusData: serializeData(A.factoryState(state)) }) }
const seed = { ref: ref(1), address: creator, lovelace: 200_000_000n, assets: {}, mesh: utxo(1, 200_000_000) }
const settings = { mesh: mesh(ref(8), { script: "5e".repeat(28) }, { lovelace: 5_000_000, ["5e".repeat(28) + "73657474696e6773"]: 1 }, { plutusData: "d8799fd8799fd8799fd87980193a981a9a7ec8001a001e8480ffffd87a80d87a80ff" }) }
const sizes = {}
const c = P.create(ctx, { creator, seed, factory, settings, nowMs: now })
const collateral = (await import("@meshsdk/core")).collateral
const b1 = await builder.build([...parts(c, scripts), collateral({ utxo: utxo(2, 50_000_000) })], { payer: { changeAddress: payerAddr, utxos: [utxo(3, 100_000_000)] } })
sizes.create = (b1.tx ?? b1.signedTx).length / 2 + 104
const node = { ref: ref(40), address: { script: ctx.policy }, lovelace: 3_000_000n, assets: { [ctx.policy + A.nodeName(c.drawId)]: 1n }, datum: c.outputs[1].decoded }
node.mesh = mesh(node.ref, node.address, { lovelace: 3_000_000, [ctx.policy + A.nodeName(c.drawId)]: 1 }, { plutusData: c.outputs[1].datum ? serializeData(c.outputs[1].datum) : undefined })
const o = P.placeOrder(ctx, { drawId: c.drawId, owner: creator, holder: creator }).outputs[0]
const order = { ref: ref(41), address: o.address, lovelace: o.lovelace, assets: {}, datum: o.decoded, mesh: mesh(ref(41), o.address, { lovelace: 8_000_000 }, { plutusData: serializeData(o.datum) }) }
const f = P.fill(ctx, { node, order, nowMs: now + 60_000n })
const b2 = await builder.build([...parts(f, scripts), collateral({ utxo: utxo(2, 50_000_000) })], { payer: { changeAddress: payerAddr, utxos: [utxo(3, 100_000_000)] } })
sizes.fill = (b2.tx ?? b2.signedTx).length / 2 + 104
console.log(JSON.stringify({ evidence: "offline Mesh build with provisional units, plus one 104-byte vkey witness; not chain-evaluated", txBytes: sizes }))
// Output order: planned outputs must sit at their planned indexes, change after.
const { TxParser } = await import("@meshsdk/core")
for (const [name, plan, b] of [["create", c, b1], ["fill", f, b2]]) {
  const outs = b.outputs ?? b.data?.outputs
  const got = (outs ?? []).map(x => x.address)
  const want = plan.outputs.map(x => toBech32(x.address))
  const ok = want.every((a, i) => got[i] === a)
  console.log(JSON.stringify({ outputOrder: name, plannedFirst: ok, outputs: got.length, planned: want.length }))
  if (!ok) process.exitCode = 1
}
