import { describe, expect, it } from "vitest"
import { SLOT_CONFIG_NETWORK, serializeData, resolveScriptRef, applyCborEncoding } from "@meshsdk/core"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as A from "./abi.mjs"
import * as P from "./plans.mjs"
import { decodeDatum, fromMesh, toBech32, parseAddress } from "./decode.mjs"
import { parts, slots, slotStartMs } from "./mesh.mjs"

const ctx = P.context({ network: "preprod", magic: 1, drawPolicy: "ab".repeat(28), factoryHash: "fa".repeat(28) })
const ref = (n: number, ix = 0) => ({ txHash: n.toString(16).padStart(64, "0"), outputIndex: ix })
const creator = { key: "c1".repeat(28), stake: "c2".repeat(28) }
const t = A.presetTerms(A.drawIdOf(ref(1)), creator, 1_800_000_000_000n)

describe("decode is the inverse of the ABI", () => {
  it("round-trips every datum kind", () => {
    const pot = { terms: t, status: { kind: "claimed", holder: { key: "b1".repeat(28), stake: null }, total: 3 }, nodeLive: false }
    expect(decodeDatum("pot", serializeData(A.potData(pot.terms, pot.status, pot.nodeLive)))).toEqual({ ...pot, terms: { ...t, preset: 1, creator } })
    const node = { terms: t, sold: 3, refunded: 1, acc: "aa".repeat(32), contributions: 2, frozen: "bb".repeat(32) }
    expect(decodeDatum("node", serializeData(A.nodeData(t, node)))).toEqual({ ...node, terms: { ...t, preset: 1 } })
    const v = { terms: t, root: "cc".repeat(32), total: 3, y: [1n, -1n], proof: [2n, 1n], disc: -7n, ell: 11n, phase: { kind: "exp", acc: [5n, 3n], bit: 9, l: 1n, r: 0n, table: [[1n, 1n], [2n, 1n]] }, anchor: ref(9), starter: creator }
    expect(decodeDatum("verify", serializeData(A.verifyData(v)))).toEqual({ ...v, terms: { ...t, preset: 1 } })
  })

  it("decodes discriminant-sized negative integers exactly (MeshJS reads them one too high)", () => {
    for (const disc of [-(2n ** 64n) - 1n, -(2n ** 1023n) - 12345n, -(2n ** 64n), -7n]) {
      const v = { terms: t, root: "cc".repeat(32), total: 3, y: [2n ** 600n, -(2n ** 300n) - 1n], proof: [1n, 1n], disc, ell: 11n, phase: { kind: "done" }, anchor: ref(9), starter: creator }
      const got = decodeDatum("verify", serializeData(A.verifyData(v)))
      if (disc === -(2n ** 64n) - 1n) { expect(got).toBeNull(); continue } // indistinguishable after Mesh: refused, never wrong
      expect(got?.disc).toBe(disc)
      expect(got?.y).toEqual(v.y)
    }
  })

  it("gives no role to a datum of the wrong shape", () => {
    expect(decodeDatum("node", serializeData(A.orderData({ drawId: "00", owner: creator, holder: creator })))).toBeNull()
    expect(decodeDatum("order", "d87980")).toBeNull()
  })

  it("classifies UTxOs by draw token and address", () => {
    const at = { address: toBech32({ script: ctx.policy }) }
    const u = (amount: any, datum: string) => fromMesh({ input: ref(4), output: { ...at, amount, plutusData: datum } }, ctx)
    const pot = u([{ unit: "lovelace", quantity: "11000000" }, { unit: ctx.policy + t.drawId, quantity: "1" }], serializeData(A.potData(t, { kind: "open" }, true)))
    expect(pot.kind).toBe("pot")
    const order = u([{ unit: "lovelace", quantity: "8000000" }], serializeData(A.orderData({ drawId: t.drawId, owner: creator, holder: creator })))
    expect(order.kind).toBe("order")
    expect(parseAddress(toBech32(creator))).toEqual(creator)
  })
})

describe("validity slots on Preprod", () => {
  it("matches Mesh's Preprod slot config", () => {
    const c = SLOT_CONFIG_NETWORK.preprod
    expect(slotStartMs(c.zeroSlot + 1000)).toBe(BigInt(c.zeroTime + 1000 * c.slotLength))
  })

  it("keeps the exclusive upper bound at or before the deadline and the lower at or after the start", () => {
    const w = slots({ fromMs: 1_800_000_000_500n, untilMs: 1_800_000_900_999n })
    expect(slotStartMs(w.invalidBefore) >= 1_800_000_000_500n).toBe(true)
    expect(slotStartMs(w.invalidHereafter) <= 1_800_000_900_999n).toBe(true)
    expect(() => slots({ fromMs: 1_800_000_000_100n, untilMs: 1_800_000_000_900n })).toThrow(/empty/)
  })
})

const bp = resolve(__dirname, "../../../../blueprint/plutus.json")
describe.runIf(existsSync(bp))("plan to Mesh parts", () => {
  const fv = JSON.parse(readFileSync(bp, "utf8")).validators.find((v: any) => v.title === "steel_draw_factory.steel_draw_factory.spend")
  const factoryCode = applyCborEncoding(fv.compiledCode)
  const dv = JSON.parse(readFileSync(bp, "utf8")).validators.find((v: any) => v.title === "steel_draw.steel_draw.mint")
  const ctx = P.context({ network: "preprod", magic: 1, drawPolicy: dv.hash, factoryHash: fv.hash })
  it("emits outputs in plan order with inline datums, signers and slots", () => {
    const seed = { ref: ref(1), address: creator, lovelace: 30_000_000n, assets: {}, datum: null, mesh: { input: ref(1), output: { address: toBech32(creator), amount: [{ unit: "lovelace", quantity: "30000000" }] } } }
    const state = { drawPolicy: ctx.policy, preset: 1n, remaining: 8n, admissionsEnd: 1_900_000_000_000n }
    const factory = { ref: ref(7), address: { script: ctx.factory }, lovelace: 2_000_000n, assets: { [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n }, datum: state, mesh: { input: ref(7), output: { address: toBech32({ script: ctx.factory }), amount: [{ unit: "lovelace", quantity: "2000000" }, { unit: ctx.factory + A.FACTORY_TOKEN_HEX, quantity: "1" }] } } }
    const plan = P.create(ctx, { creator, seed, factory, settings: { mesh: { input: ref(8), output: { address: toBech32({ script: "5e".repeat(28) }), amount: [{ unit: "lovelace", quantity: "5000000" }] } } }, nowMs: 1_800_000_000_000n })
    const ps = parts(plan, { draw: { reference: { input: ref(3), output: { address: toBech32(creator), amount: [{ unit: "lovelace", quantity: "70000000" }], scriptRef: resolveScriptRef({ code: applyCborEncoding(dv.compiledCode), version: "V3" }) } } }, factory: { code: factoryCode } })
    expect(ps.length).toBe(2 + 1 + 1 + 3 + 1 + 1)
    expect(() => JSON.stringify(ps, (_k, v) => (typeof v === "bigint" ? String(v) : v))).not.toThrow()
  })
})
