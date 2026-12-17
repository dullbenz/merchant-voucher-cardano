import { describe, expect, it } from "vitest"
import { resolve } from "node:path"
import { readFileSync } from "node:fs"
import { checkManifest, checkOperatorRecord, keyOf, loadManifest, SETUP_STEPS } from "./manifest.mjs"
import { networkOf } from "./abi.mjs"
import { toBech32 } from "./decode.mjs"
import { context } from "./plans.mjs"

const template = resolve(__dirname, "../../../deployments/sealdraw.template.json")
const F = "fa".repeat(28), P = "ab".repeat(28), V = "cd".repeat(28)
const ref = (b: string, i = 0) => ({ txHash: b.repeat(32), outputIndex: i })
function deployed(network = "preprod") {
  const net = networkOf(network)
  const key = (k: string) => toBech32({ key: k.repeat(28) }, net)
  const c = SETUP_STEPS.map((step, i) => ({
    step, txHash: (i === 1 ? "11" : i === 2 ? "22" : i === 3 ? "23" : "3" + i).repeat(32),
    block: ("b" + i).repeat(32), height: 100 + i, slot: String(1000 + i), depthAtVerify: 3,
  }))
  return {
    ...JSON.parse(readFileSync(template, "utf8")),
    status: "deployed", network, magic: net.magic,
    id: `sealdraw-${network}-` + F.slice(0, 16), manifestDigest: "33".repeat(32),
    parameters: { bootstrapRef: ref("10") },
    settings: { policy: "5e".repeat(28), name: "73657474696e6773", address: toBech32({ script: "5f".repeat(28) }, net) },
    verifierHash: V, factoryHash: F, drawPolicy: P,
    factoryAddress: toBech32({ script: F }, net), drawAddress: toBech32({ script: P }, net),
    drawReferenceRef: ref("22"), verifierReferenceRef: ref("23"), bootstrapTx: "11".repeat(32),
    referenceAddress: key("c1"), bootstrapAddress: key("c2"), confirmations: c,
  }
}

describe("deployment manifest", () => {
  it("refuses the committed template: nothing is deployed", () => {
    expect(() => loadManifest(template)).toThrow(/not deployed/)
  })
  it("accepts a complete record on either network and feeds plans.context", () => {
    for (const network of ["preprod", "mainnet"]) {
      const ok = checkOperatorRecord(deployed(network))
      const ctx = context(ok)
      expect(ctx.policy).toBe(P)
      expect(ctx.verifier).toBe(V)
      expect(ctx.network.name).toBe(network)
      expect(ctx.timing.sealMs).toBe(600_000n)
    }
  })
  it("refuses another schema and a relabelled factory or network", () => {
    expect(() => checkManifest({ ...deployed(), schema: "seal-draw/deployment/v1" })).toThrow(/schema/)
    expect(() => checkManifest({ ...deployed(), id: "sealdraw-preprod-" + "ab".repeat(8) })).toThrow(/deployment id/)
    expect(() => checkManifest({ ...deployed("mainnet"), id: "sealdraw-preprod-" + F.slice(0, 16) })).toThrow(/deployment id/)
  })
  it("refuses a magic or address of another network", () => {
    expect(() => checkManifest({ ...deployed(), magic: 2 })).toThrow(/magic/)
    expect(() => checkManifest({ ...deployed("mainnet"), magic: 1 })).toThrow(/magic/)
    expect(() => checkManifest({ ...deployed(), network: "preview" })).toThrow(/network/)
    const testnetDraw = deployed().drawAddress
    expect(() => checkManifest({ ...deployed("mainnet"), drawAddress: testnetDraw })).toThrow(/addresses/)
  })
  it("refuses incomplete records and fractional-second timing", () => {
    expect(() => checkManifest({ ...deployed(), drawPolicy: null })).toThrow(/hashes/)
    expect(() => checkManifest({ ...deployed(), verifierReferenceRef: null })).toThrow(/reference scripts/)
    expect(() => checkManifest({ ...deployed(), timing: { ...deployed().timing, sealMs: "1800500" } })).toThrow(/whole seconds/)
    expect(() => checkManifest({ ...deployed(), release: { blueprintTitles: { draw: "seal_draw.seal_draw", factory: "seal_draw_factory.seal_draw_factory" } } })).toThrow(/V3/)
  })
  it("requires five ordered setup confirmations that match the record", () => {
    const m = deployed()
    expect(() => checkOperatorRecord({ ...m, confirmations: m.confirmations.slice(0, 4) })).toThrow(/5 setup/)
    expect(() => checkOperatorRecord({ ...m, confirmations: [m.confirmations[1], m.confirmations[0], ...m.confirmations.slice(2)] })).toThrow(/must be S1/)
    const shallow = m.confirmations.map((c: object, i: number) => (i === 4 ? { ...c, depthAtVerify: 2 } : c))
    expect(() => checkOperatorRecord({ ...m, confirmations: shallow })).toThrow(/depth/)
    expect(() => checkOperatorRecord({ ...m, referenceAddress: m.bootstrapAddress })).toThrow(/other than the bootstrap/)
  })
  it("accepts an existing verifier registration only for S5 and only from before S1", () => {
    const m = deployed()
    const earlier = { ...m.confirmations[4], height: 50, slot: "500", existing: true }
    const ok = checkOperatorRecord({ ...m, confirmations: [...m.confirmations.slice(0, 4), earlier] })
    expect(ok.confirmations[4].existing).toBe(true)
    expect(() => checkOperatorRecord({ ...m, confirmations: [...m.confirmations.slice(0, 4), { ...m.confirmations[4], existing: true }] })).toThrow(/predate S1/)
    expect(() => checkOperatorRecord({ ...m, confirmations: [...m.confirmations.slice(0, 4), { ...earlier, existing: "yes" }] })).toThrow(/only the verifier/)
    const moved = m.confirmations.map((c: object, i: number) => (i === 3 ? { ...c, existing: true } : c))
    expect(() => checkOperatorRecord({ ...m, confirmations: moved })).toThrow(/only the verifier/)
    expect(() => checkOperatorRecord({ ...m, confirmations: [...m.confirmations.slice(0, 4), { ...m.confirmations[4], height: 50, slot: "500" }] })).toThrow(/precedes/)
  })
  it("accepts only canonical key addresses of the record's network", () => {
    const pre = networkOf("preprod"), main = networkOf("mainnet")
    const a = toBech32({ key: "c1".repeat(28) }, pre)
    expect(keyOf(a, "x", pre)).toBe("c1".repeat(28))
    expect(() => keyOf(a, "x", main)).toThrow(/mainnet key address/)
    expect(() => keyOf(toBech32({ script: "c1".repeat(28) }, pre), "x", pre)).toThrow(/key address/)
  })
})
