import { describe, expect, it } from "vitest"
import { deserializeAddress } from "@meshsdk/core"
import { readFileSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import * as A from "./abi.mjs"
import { applyFamily } from "./apply.mjs"

const ref = (n: number, ix: number) => ({ txHash: n.toString(16).padStart(64, "0"), outputIndex: ix })

describe("SealDraw ABI (cross-checked on chain by lib/seal_draw/abi.test.ak)", () => {
  const draw = A.drawIdOf(ref(1, 0))

  it("token names have the four role lengths", () => {
    expect(draw.length / 2).toBe(24)
    expect(A.nodeName(draw, 1).length / 2).toBe(26)
    expect(A.nodeName(draw, 1023).length / 2).toBe(26)
    expect(() => A.nodeName(draw, 0)).toThrow()
    expect(() => A.nodeName(draw, 1024)).toThrow()
    expect(A.verifyName("ab".repeat(28), draw, ref(9, 0)).length / 2).toBe(28)
    expect(A.receiptName(draw, 5, 7).length / 2).toBe(32)
  })

  it("parses its own receipt names and nothing else", () => {
    for (const [h, i] of [[1, 0], [1, 1], [2, 7], [1023, 70]]) expect(A.receiptIndex(draw, A.receiptName(draw, h, i))).toEqual({ h, i })
    expect(A.receiptIndex(A.drawIdOf(ref(1, 1)), A.receiptName(draw, 1, 1))).toBeNull()
    expect(A.receiptIndex(draw, A.nodeName(draw, 1))).toBeNull()
    // Node 0 and nodes past 1023 are not in the grammar.
    expect(A.receiptIndex(draw, draw + "0000" + "000001" + "000001")).toBeNull()
    expect(A.receiptIndex(draw, draw + "0400" + "000001" + "000001")).toBeNull()
  })

  it("refuses widths that do not fit instead of truncating", () => {
    expect(() => A.be(256, 1)).toThrow()
    expect(() => A.be(-1, 4)).toThrow()
    expect(() => A.receiptName(draw, 1, 1 << 24)).toThrow()
    expect(() => A.sealAcc("00".repeat(32), "00".repeat(31))).toThrow()
    expect(() => A.spendAction.contribute("00".repeat(33))).toThrow()
  })

  it("derives the three deadlines from close and the release timing", () => {
    const t = A.termsFor(draw, { key: "c1".repeat(28) }, { price: 7_500_000n, opens: 1_800_000_000_000n - 3_600_000n, close: 1_800_000_000_000n, maxIssued: 100 }, A.TIMING)
    expect(t.sealEnd - t.close).toBe(600_000n)
    expect(t.refundAt - t.sealEnd).toBe(604_800_000n)
    expect(t.iterations).toBe(1_560_000_000n)
    // A sale of at most W: no seal window, T = sale × rate.
    const short = A.termsFor(draw, { key: "c1".repeat(28) }, { price: 7_500_000n, opens: 1_800_000_000_000n - 300_000n, close: 1_800_000_000_000n, maxIssued: 100 }, A.TIMING)
    expect(short.sealEnd).toBe(short.close)
    expect(short.refundAt - short.close).toBe(604_800_000n)
    expect(short.iterations).toBe(780_000_000n)
    const atW = A.termsFor(draw, { key: "c1".repeat(28) }, { price: 7_500_000n, opens: 1_800_000_000_000n - 600_000n, close: 1_800_000_000_000n, maxIssued: 100 }, A.TIMING)
    expect(atW.sealEnd).toBe(atW.close)
    expect(atW.iterations).toBe(1_560_000_000n)
    expect(t.price).toBe(7_500_000n)
    expect(t.maxIssued).toBe(100n)
    expect(A.termsFor(draw, { key: "c1".repeat(28) }, { price: 1n, opens: -3_600_000n, close: 0n }, A.TIMING).maxIssued).toBe(1n << 24n)
  })

  it("prices orders and the prize from the draw's own price", () => {
    expect(A.orderLovelace(7_500_000n)).toBe(10_500_000n)
    expect(A.CREATOR_LOCK).toBe(14_000_000n)
    expect(A.prizeAt(7_500_000n, 8)).toBe(63_000_000n)
  })

  it("refuses a ticket cap outside 1..2^24", () => {
    for (const bad of [0, -1, 1.5, "01", 2 ** 24 + 1, "x"]) expect(() => A.capacityOf(bad)).toThrow(/ticket cap/)
    expect(A.capacityOf(2 ** 24)).toBe(1n << 24n)
  })

  it("names only the two supported networks", () => {
    expect(A.networkOf("mainnet")).toMatchObject({ magic: 764824073, id: 1, addressPrefix: "addr1" })
    expect(A.networkOf("preprod")).toMatchObject({ magic: 1, id: 0, addressPrefix: "addr_test1" })
    for (const bad of ["preview", "Mainnet", undefined]) expect(() => A.networkOf(bad)).toThrow(/mainnet or preprod/)
  })

  it("rejects addresses the validator does not support", () => {
    expect(() => A.address({ key: "c1".repeat(27) })).toThrow()
    expect(() => A.address({ key: "c1".repeat(28), stake: "zz" })).toThrow()
  })
})

const blueprint = resolve(__dirname, "../../../../blueprint/plutus.json")
describe.runIf(existsSync(blueprint))("SealDraw parameter application", () => {
  const bp = JSON.parse(readFileSync(blueprint, "utf8"))
  const params = { bootstrapRef: ref(6, 0), settingsPolicy: "5e".repeat(28), settingsName: "73657474696e6773", timing: A.TIMING }

  it("fails closed for a network it does not know", () => {
    expect(() => applyFamily(bp, { ...params, network: "preview" })).toThrow(/mainnet or preprod/)
    expect(() => applyFamily(bp, { ...params })).toThrow(/mainnet or preprod/)
  })

  it("applies verifier, factory, then draw; the draw hash depends on the factory, network and timing", () => {
    const a = applyFamily(bp, { ...params, network: "preprod" })
    const b = applyFamily(bp, { ...params, bootstrapRef: ref(6, 1), network: "preprod" })
    const m = applyFamily(bp, { ...params, network: "mainnet" })
    const t = applyFamily(bp, { ...params, network: "preprod", timing: { ...A.TIMING, sealMs: 300_000n } })
    expect(a.factory.hash).not.toBe(b.factory.hash)
    expect(a.draw.policy).not.toBe(b.draw.policy)
    expect(new Set([a.draw.policy, m.draw.policy, t.draw.policy]).size).toBe(3)
    // The verifier has no parameters: one hash on every network.
    expect(m.verifier.hash).toBe(a.verifier.hash)
    expect(a.draw.address.startsWith("addr_test1w")).toBe(true)
    expect(m.draw.address.startsWith("addr1w")).toBe(true)
    expect(a.verifier.reward.startsWith("stake_test17")).toBe(true)
    expect(m.verifier.reward.startsWith("stake17")).toBe(true)
    for (const f of [a, m]) {
      expect(deserializeAddress(f.draw.address).scriptHash).toBe(f.draw.policy)
      expect(deserializeAddress(f.factory.address).scriptHash).toBe(f.factory.hash)
    }
    // Each reference script must fit one 16,384-byte transaction with room for inputs.
    expect(a.draw.bytes).toBeLessThan(15_500)
    expect(a.verifier.bytes).toBeLessThan(15_500)
  }, 120_000)
})
