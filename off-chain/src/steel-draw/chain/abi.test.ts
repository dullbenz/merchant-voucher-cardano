import { describe, expect, it } from "vitest"
import { deserializeAddress } from "@meshsdk/core"
import { readFileSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import * as A from "./abi.mjs"
import { applyFamily } from "./apply.mjs"

const ref = (n: number, ix: number) => ({ txHash: n.toString(16).padStart(64, "0"), outputIndex: ix })

describe("steel draw ABI (cross-checked on chain by lib/steel_draw/abi.test.ak)", () => {
  const draw = A.drawIdOf(ref(1, 0))

  it("token names have the four role lengths", () => {
    expect(draw.length / 2).toBe(24)
    expect(A.nodeName(draw).length / 2).toBe(26)
    expect(A.verifyName("ab".repeat(28), draw, ref(9, 0)).length / 2).toBe(28)
    expect(A.receiptName(draw, 7).length / 2).toBe(32)
  })

  it("parses its own receipt names and nothing else", () => {
    for (const i of [0, 1, 7]) expect(A.receiptIndex(draw, A.receiptName(draw, i))).toBe(i)
    expect(A.receiptIndex(A.drawIdOf(ref(1, 1)), A.receiptName(draw, 1))).toBeNull()
    expect(A.receiptIndex(draw, A.nodeName(draw))).toBeNull()
  })

  it("refuses widths that do not fit instead of truncating", () => {
    expect(() => A.be(256, 1)).toThrow()
    expect(() => A.be(-1, 4)).toThrow()
    expect(() => A.receiptName(draw, 1 << 24)).toThrow()
    expect(() => A.sealAcc("00".repeat(32), "00".repeat(31))).toThrow()
    expect(() => A.spendAction.contribute("00".repeat(33))).toThrow()
  })

  it("fixes every preset amount and the three deadlines from close", () => {
    const t = A.presetTerms(draw, { key: "c1".repeat(28) }, 1_000_000n)
    expect(t.sealEnd - t.close).toBe(180_000n)
    expect(t.refundAt - t.close).toBe(7_200_000n)
    expect(A.ORDER_LOVELACE).toBe(8_000_000n)
    expect(A.CREATOR_LOCK).toBe(14_000_000n)
    expect(A.prizeAt(8)).toBe(43_000_000n)
  })

  it("rejects addresses the validator does not support", () => {
    expect(() => A.address({ key: "c1".repeat(27) })).toThrow()
    expect(() => A.address({ key: "c1".repeat(28), stake: "zz" })).toThrow()
  })
})

const blueprint = resolve(__dirname, "../../../../blueprint/plutus.json")
describe.runIf(existsSync(blueprint))("steel draw parameter application", () => {
  const bp = JSON.parse(readFileSync(blueprint, "utf8"))
  const params = { bootstrapRef: ref(6, 0), settingsPolicy: "5e".repeat(28), settingsName: "73657474696e6773" }

  it("fails closed for any network other than Preprod", () => {
    expect(() => applyFamily(bp, { ...params, magic: 42 })).toThrow(/Preprod-only/)
    expect(() => applyFamily(bp, { ...params, magic: 764824073 })).toThrow(/Preprod-only/)
  })

  it("applies factory then draw, and the draw hash depends on the factory", () => {
    const a = applyFamily(bp, { ...params, magic: 1 })
    const b = applyFamily(bp, { ...params, bootstrapRef: ref(6, 1), magic: 1 })
    expect(a.factory.hash).not.toBe(b.factory.hash)
    expect(a.draw.policy).not.toBe(b.draw.policy)
    expect(a.draw.address.startsWith("addr_test1w")).toBe(true)
    expect(deserializeAddress(a.draw.address).scriptHash).toBe(a.draw.policy)
    expect(deserializeAddress(a.factory.address).scriptHash).toBe(a.factory.hash)
    // Reference-script carrier must fit one 16,384-byte transaction.
    expect(a.draw.bytes).toBeLessThan(15_500)
  }, 60_000)
})
