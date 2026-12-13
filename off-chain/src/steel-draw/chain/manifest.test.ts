import { describe, expect, it } from "vitest"
import { resolve } from "node:path"
import { readFileSync } from "node:fs"
import { checkManifest, loadManifest } from "./manifest.mjs"
import { context } from "./plans.mjs"

const template = resolve(__dirname, "../../../deployments/steel-draw-preprod.template.json")
const deployed = () => ({
  ...JSON.parse(readFileSync(template, "utf8")),
  status: "deployed",
  id: "steel-draw-preprod-1", manifestDigest: "33".repeat(32), factoryScriptCbor: "59",
  parameters: { bootstrapRef: { txHash: "11".repeat(32), outputIndex: 0 } },
  settings: { policy: "5e".repeat(28), name: "73657474696e6773", address: "addr_test1wexample" },
  factoryHash: "fa".repeat(28), drawPolicy: "ab".repeat(28),
  factoryAddress: "addr_test1wexample", drawAddress: "addr_test1wexample",
  drawReferenceRef: { txHash: "22".repeat(32), outputIndex: 0 }, bootstrapTx: "11".repeat(32),
})

describe("deployment manifest", () => {
  it("refuses the committed template: nothing is deployed", () => {
    expect(() => loadManifest(template)).toThrow(/not deployed/)
  })
  it("accepts a complete Preprod record and feeds plans.context", () => {
    const ok = checkManifest(deployed())
    expect(context(ok).policy).toBe("ab".repeat(28))
  })
  it("refuses other networks, real value and incomplete records", () => {
    expect(() => checkManifest({ ...deployed(), network: "mainnet", magic: 764824073 })).toThrow(/Preprod/)
    expect(() => checkManifest({ ...deployed(), magic: 2 })).toThrow(/Preprod/)
    expect(() => checkManifest({ ...deployed(), testAdaOnly: false })).toThrow(/test ADA/)
    expect(() => checkManifest({ ...deployed(), drawPolicy: null })).toThrow(/draw policy/)
    expect(() => checkManifest({ ...deployed(), drawAddress: "addr1wxyz" })).toThrow(/addresses/)
  })
})
