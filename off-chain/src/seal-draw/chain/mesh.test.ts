import { describe, expect, it } from "vitest"
import { SLOT_CONFIG_NETWORK, serializeData, resolveScriptRef, applyCborEncoding } from "@meshsdk/core"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as A from "./abi.mjs"
import * as P from "./plans.mjs"
import { decodeDatum, fromMesh, toBech32, parseAddress } from "./decode.mjs"
import * as Cst from "@meshsdk/core-cst"
import { parts, slots, slotStartMs } from "./mesh.mjs"

const manifest = (network: string, magic: number, drawPolicy = "ab".repeat(28), factoryHash = "fa".repeat(28), verifierHash = "cd".repeat(28)) => ({
  network, magic, drawPolicy, factoryHash, verifierHash,
  timing: { sealMs: "600000", settleMs: "604800000", rate: "2600000" },
  release: { blueprintTitles: P.RELEASE_TITLES },
})
const ctx = P.context(manifest("preprod", 1))
const pre = A.networkOf("preprod"), main = A.networkOf("mainnet")
const ref = (n: number, ix = 0) => ({ txHash: n.toString(16).padStart(64, "0"), outputIndex: ix })
const creator = { key: "c1".repeat(28), stake: "c2".repeat(28) }
const t = A.termsFor(A.drawIdOf(ref(1)), creator, { price: 7_500_000n, opens: 1_800_000_000_000n - 3_600_000n, close: 1_800_000_000_000n, maxIssued: 100 }, A.TIMING)
const decodedTerms = { ...t, preset: 3 }
const Y = "0102".repeat(50)

describe("decode is the inverse of the ABI", () => {
  it("round-trips every datum kind", () => {
    const pot = { terms: t, status: { kind: "claimed", holder: { key: "b1".repeat(28), stake: null }, total: 3 }, nodes: 3, closed: 1 }
    expect(decodeDatum("pot", serializeData(A.potData(pot.terms, pot.status, pot.nodes, pot.closed)))).toEqual({ ...pot, terms: decodedTerms })
    const open = { terms: t, status: { kind: "open" }, nodes: null, closed: 0 }
    expect(decodeDatum("pot", serializeData(A.potData(open.terms, open.status, open.nodes, open.closed)))).toEqual({ ...open, terms: decodedTerms })
    const node = {
      terms: t, h: 5, sold: 3, refunded: 1, held: 8_000_000n, acc: "aa".repeat(32), contributions: 2,
      funder: { key: "b1".repeat(28), stake: "b2".repeat(28) }, split: 0, frozen: { digest: "bb".repeat(32), left: 4, right: 0, nodes: 3 },
    }
    expect(decodeDatum("node", serializeData(A.nodeData(t, node)))).toEqual({ ...node, terms: decodedTerms })
    const fresh = { terms: t, h: 1, sold: 0, refunded: 0, held: 0n, acc: "aa".repeat(32), contributions: 0, funder: null, split: null, frozen: null }
    expect(decodeDatum("node", serializeData(A.nodeData(t, fresh)))).toEqual({ ...fresh, terms: decodedTerms })
    for (const phase of [{ kind: "encode" }, { kind: "disc", counter: 4, rounds: 2 }, { kind: "ell", counter: 0, rounds: 31 }, { kind: "exp", acc: [5n, 3n], bit: 9, l: 1n, r: 0n, table: [[1n, 1n], [2n, 1n]] }, { kind: "done" }]) {
      const v = { terms: t, root: "cc".repeat(32), total: 3, y: [1n, -1n], ySer: Y, proof: [2n, 1n], disc: -7n, ell: 11n, phase, anchor: ref(9), starter: creator }
      expect(decodeDatum("verify", serializeData(A.verifyData(v)))).toEqual({ ...v, terms: decodedTerms })
    }
    expect(decodeDatum("factory", serializeData(A.factoryData({ drawPolicy: "ab".repeat(28), preset: 3n })))).toEqual({ drawPolicy: "ab".repeat(28), preset: 3n })
  })

  it("decodes discriminant-sized negative integers exactly (MeshJS reads them one too high)", () => {
    for (const disc of [-(2n ** 64n) - 1n, -(2n ** 1023n) - 12345n, -(2n ** 64n), -7n]) {
      const v = { terms: t, root: "cc".repeat(32), total: 3, y: [2n ** 600n, -(2n ** 300n) - 1n], ySer: Y, proof: [1n, 1n], disc, ell: 11n, phase: { kind: "done" }, anchor: ref(9), starter: creator }
      const got = decodeDatum("verify", serializeData(A.verifyData(v)))
      if (disc === -(2n ** 64n) - 1n) { expect(got).toBeNull(); continue } // indistinguishable after Mesh: refused, never wrong
      expect(got?.disc).toBe(disc)
      expect(got?.y).toEqual(v.y)
    }
  })

  it("reads the ContractsLibrary Settings params", () => {
    const params = A.C(A.bool(false), 600_000n, 2_592_000_000n, 1_000_000n)
    const datum = serializeData(A.C(A.C(params), A.none, A.none))
    expect(decodeDatum("settings", datum)).toEqual({ pauseNewDraws: false, minSaleMs: 600_000n, maxSaleMs: 2_592_000_000n, minTicketPrice: 1_000_000n })
    expect(decodeDatum("settings", serializeData(A.C(A.C(A.C(A.bool(false), 1n, 2n)), A.none, A.none)))).toBeNull()
  })

  it("gives no role to a datum of the wrong shape", () => {
    expect(decodeDatum("node", serializeData(A.orderData({ drawId: "00", owner: creator, holder: creator })))).toBeNull()
    expect(decodeDatum("order", "d87980")).toBeNull()
  })

  it("classifies UTxOs by draw token and address", () => {
    const at = { address: toBech32({ script: ctx.policy }, pre) }
    const u = (amount: any, datum: string) => fromMesh({ input: ref(4), output: { ...at, amount, plutusData: datum } }, ctx)
    const pot = u([{ unit: "lovelace", quantity: "11000000" }, { unit: ctx.policy + t.drawId, quantity: "1" }], serializeData(A.potData(t, { kind: "open" }, null, 0)))
    expect(pot.kind).toBe("pot")
    const order = u([{ unit: "lovelace", quantity: "10500000" }], serializeData(A.orderData({ drawId: t.drawId, owner: creator, holder: creator })))
    expect(order.kind).toBe("order")
  })

  it("encodes addresses for the network asked, and only a known one", () => {
    expect(toBech32(creator, pre).startsWith("addr_test1q")).toBe(true)
    expect(toBech32(creator, main).startsWith("addr1q")).toBe(true)
    expect(toBech32({ script: ctx.policy }, main).startsWith("addr1w")).toBe(true)
    expect(parseAddress(toBech32(creator, main))).toEqual(creator)
    expect(() => toBech32(creator, undefined)).toThrow(/network/)
  })
})

describe("validity slots per network", () => {
  it("matches Mesh's slot config on preprod and mainnet", () => {
    for (const [net, c] of [[pre, SLOT_CONFIG_NETWORK.preprod], [main, SLOT_CONFIG_NETWORK.mainnet]] as const) {
      expect(slotStartMs(c.zeroSlot + 1000, net)).toBe(BigInt(c.zeroTime + 1000 * c.slotLength))
    }
  })

  it("keeps the exclusive upper bound at or before the deadline and the lower at or after the start", () => {
    for (const net of [pre, main]) {
      const w = slots({ fromMs: 1_800_000_000_500n, untilMs: 1_800_000_900_999n }, net)
      expect(slotStartMs(w.invalidBefore, net) >= 1_800_000_000_500n).toBe(true)
      expect(slotStartMs(w.invalidHereafter, net) <= 1_800_000_900_999n).toBe(true)
      expect(() => slots({ fromMs: 1_800_000_000_100n, untilMs: 1_800_000_000_900n }, net)).toThrow(/empty/)
    }
  })
})

const bp = resolve(__dirname, "../../../../blueprint/plutus.json")
describe.runIf(existsSync(bp))("plan to Mesh parts", () => {
  const validators = JSON.parse(readFileSync(bp, "utf8")).validators
  const byTitle = (title: string) => validators.find((v: any) => v.title === title)
  const dv = byTitle("seal_draw.seal_draw.mint"), fv = byTitle("seal_draw_factory.seal_draw_factory.mint"), vv = byTitle("seal_draw_verifier.seal_draw_verifier.withdraw")
  const c = P.context(manifest("preprod", 1, dv.hash, fv.hash, vv.hash))
  const carrier = (code: string, n: number) => ({ input: ref(n), output: { address: toBech32(creator, pre), amount: [{ unit: "lovelace", quantity: "70000000" }], scriptRef: resolveScriptRef({ code: applyCborEncoding(code), version: "V3" }) } })
  const scripts = { draw: { reference: carrier(dv.compiledCode, 3) }, verifier: { reference: carrier(vv.compiledCode, 4) } }
  const mesh = (u: any) => ({ ...u, mesh: { input: u.ref, output: { address: toBech32(u.address, pre), amount: [{ unit: "lovelace", quantity: String(u.lovelace) }, ...Object.entries(u.assets).map(([unit, q]) => ({ unit, quantity: String(q) }))] } } })
  const json = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? String(v) : v))

  it("emits a create with the factory and Settings as reference inputs", () => {
    const seed = mesh({ ref: ref(1), address: creator, lovelace: 30_000_000n, assets: {}, datum: null })
    const factory = mesh({ ref: ref(7), address: { script: c.factory }, lovelace: 2_000_000n, assets: { [c.factory + A.FACTORY_TOKEN_HEX]: 1n }, datum: { drawPolicy: c.policy, preset: 3n } })
    const settings = { ...mesh({ ref: ref(8), address: { script: "5e".repeat(28) }, lovelace: 5_000_000n, assets: {}, datum: null }), datum: { pauseNewDraws: false, minSaleMs: 600_000n, maxSaleMs: 2_592_000_000n, minTicketPrice: 1_000_000n } }
    const plan = P.create(c, { creator, seed, factory, settings, nowMs: 1_800_000_000_000n, price: 10_000_000n, close: 1_800_003_600_000n })
    const ps = parts(plan, scripts, pre)
    // seed spend, two reference reads, mint, two outputs, one signer, validity
    expect(ps.length).toBe(1 + 2 + 1 + 2 + 1 + 1)
    expect(() => json(ps)).not.toThrow()
  })

  it("adds the verifier's zero withdrawal to a progress step, and refuses another network", () => {
    const v = { terms: t, root: "cc".repeat(32), total: 3, y: [1n, 1n], ySer: Y, proof: [1n, 1n], disc: -7n, ell: 11n, phase: { kind: "encode" }, anchor: ref(9), starter: creator }
    const name = A.verifyName(c.policy, t.drawId, ref(9))
    const verify = mesh({ ref: ref(10), address: { script: c.policy }, lovelace: 12_000_000n, assets: { [c.policy + name]: 1n }, datum: v })
    const pot = mesh({ ref: ref(11), address: { script: c.policy }, lovelace: 11_000_000n, assets: { [c.policy + t.drawId]: 1n }, datum: { terms: t, status: { kind: "open" }, nodes: null, closed: 0 } })
    const plan = P.progress(c, { verify, pot, step: { n: 0, hints: [] }, next: { ...v, phase: { kind: "disc", counter: 0, rounds: 0 } }, nowMs: t.sealEnd })
    const ps = parts(plan, scripts, pre)
    expect(json(ps)).toContain(vv.hash)
    expect(json(ps)).toMatch(/stake_test17/)
    expect(() => parts(plan, scripts, main)).toThrow(/preprod, not mainnet/)
  })
})

describe("script outputs meet the ledger minimum at their fixed deposits", () => {
  // Babbage rule: (160 + serialized output bytes) × coinsPerUtxoByte, 4,310 on Preprod and Mainnet.
  const minLovelace = (address: string, lovelace: bigint, unit: string, datumHex: string) => {
    const { Serialization, Address, PlutusData, Datum } = Cst as any
    const out = new Serialization.TransactionOutput(Address.fromBech32(address), new Serialization.Value(lovelace, new Map([[unit, 1n]])))
    out.setDatum(Datum.newInlineData(PlutusData.fromCbor(datumHex)))
    return BigInt(160 + out.toCbor().length / 2) * 4310n
  }
  const big = 2 ** 24 - 1
  const worst = A.termsFor("ff".repeat(24), creator, { price: 100_000_000_000n, opens: 1_800_000_000_000n, close: 1_800_000_000_000n + 2_592_000_000n }, A.TIMING)

  it("a node with every field at its widest still fits in its 3 ADA deposit", () => {
    const n = { h: 1023, sold: big, refunded: big, held: 0n, acc: "aa".repeat(32), contributions: big, funder: creator, split: big - 1,
      frozen: { digest: "bb".repeat(32), left: big, right: big, nodes: 1023 } }
    const need = minLovelace(toBech32({ script: ctx.policy }, pre), worst.nodeDeposit, ctx.policy + A.nodeName(worst.drawId, 1023), serializeData(A.nodeData(worst, n)))
    expect(need).toBeLessThan(worst.nodeDeposit)
    // Recorded so a datum change that eats the margin is seen in review.
    expect(Number(need)).toBeLessThanOrEqual(2_805_810)
  })

  it("a claimed pot holding only its deposit still fits", () => {
    const p = A.potData(worst, { kind: "claimed", holder: creator, total: big }, 1023, 1023)
    expect(minLovelace(toBech32({ script: ctx.policy }, pre), worst.potDeposit, ctx.policy + worst.drawId, serializeData(p))).toBeLessThan(worst.potDeposit)
  })
})
