// V2 plans offline: Create references the factory (never spends it), takes an
// optional creator cap, and every later transition is the pilot's own plan
// with the draw's own capacity. Validator acceptance of the same shapes is
// covered by on-chain/lib/seal_draw/v2.test.ak. No chain is involved.
import { serializeData } from "@meshsdk/core"
import { describe, expect, it } from "vitest"
import * as A from "./abi.mjs"
import * as V2 from "./abi-v2.mjs"
import { decodeDatum, fromMesh, toBech32 } from "./decode.mjs"
import * as P from "./plans.mjs"
import { ownedPositions } from "../adapters/wire.mjs"
import { decide } from "../worker/worker.mjs"

const POLICY = "cd".repeat(28), FACTORY = "fd".repeat(28)
const V2_RELEASE = { blueprintTitles: { draw: "seal_draw_v2.seal_draw_v2", factory: "seal_draw_factory_v2.seal_draw_factory_v2" }, aiken: "1.1.24", mesh: "2.0.1" }
const ctx = P.context({ network: "preprod", magic: 1, drawPolicy: POLICY, factoryHash: FACTORY, release: V2_RELEASE })
const pilot = P.context({ network: "preprod", magic: 1, drawPolicy: "ab".repeat(28), factoryHash: "fa".repeat(28) })
const ref = (n: number, ix = 0) => ({ txHash: n.toString(16).padStart(64, "0"), outputIndex: ix })
const creator = { key: "c1".repeat(28), stake: "c2".repeat(28) }
const buyer = { key: "b1".repeat(28), stake: null }
const T0 = 1_800_000_000_000n
const YEAR = 31_536_000_000n
let txn = 100
const utxos = (plan: any) => { const id = txn++; return plan.outputs.map((o: any, i: number) => ({ ref: ref(id, i), address: o.address, lovelace: o.lovelace, assets: o.assets, datum: o.decoded ?? null })) }

function factory(preset = 2n, policy = POLICY) {
  return { ref: ref(7), address: { script: FACTORY }, lovelace: 2_000_000n, assets: { [FACTORY + A.FACTORY_TOKEN_HEX]: 1n }, datum: { drawPolicy: policy, preset } }
}
const seed = (n = 1) => ({ ref: ref(n), address: creator, lovelace: 30_000_000n, assets: {}, datum: null })
function opened(maxIssued?: string, nowMs = T0) {
  const plan = P.create(ctx, { creator, seed: seed(), factory: factory(), settings: { ref: ref(8) }, nowMs, maxIssued })
  const [pot, node] = utxos(plan)
  return { plan, pot, node }
}
const orderFor = (drawId: string) => utxos(P.placeOrder(ctx, { drawId, owner: buyer, holder: buyer }))[0]
/** A node already holding `sold` tickets (what `sold` fills would leave). */
const nodeAt = (node: any, sold: number) => ({ ...node, lovelace: 3_000_000n + BigInt(sold) * 5_000_000n, datum: { ...node.datum, sold } })

describe("SealDraw V2 plans", () => {
  it("the release comes from the pinned blueprint titles; a mixed or unknown pair is refused", () => {
    expect(pilot.release).toBe(1)
    expect(ctx.release).toBe(2)
    const titles = (draw: string, factory: string) => ({ network: "preprod", magic: 1, drawPolicy: POLICY, factoryHash: FACTORY, release: { blueprintTitles: { draw, factory } } })
    expect(P.context(titles("seal_draw.seal_draw", "seal_draw_factory.seal_draw_factory")).release).toBe(1)
    expect(() => P.context(titles("seal_draw_v2.seal_draw_v2", "seal_draw_factory.seal_draw_factory"))).toThrow(/unknown SealDraw release/)
    expect(() => P.context(titles("seal_draw_v3.seal_draw_v3", "seal_draw_factory_v2.seal_draw_factory_v2"))).toThrow(/unknown SealDraw release/)
  })

  it("create references the factory, spends only the seed and has no admission count or deadline", () => {
    const { plan } = opened()
    expect(plan.spends.map((s: any) => s.utxo.ref)).toEqual([ref(1)])
    expect(plan.reads.map((r: any) => r.ref)).toEqual([ref(8), ref(7)])
    expect(plan.outputs).toHaveLength(2)
    expect(plan.outputs.map((o: any) => o.lovelace)).toEqual([11_000_000n, 3_000_000n])
    expect(plan.terms).toMatchObject({ preset: 2, price: 5_000_000n, iterations: 1024n, maxIssued: 1n << 24n, close: T0 + 900_000n })
    expect(plan.mint.redeemer).toEqual(A.action.create(plan.terms, ref(1), ref(7)))
    expect(plan.validity.untilMs! <= plan.terms.close).toBe(true)
    // The same factory admits again, a year later: nothing was spent or counted down.
    const later = P.create(ctx, { creator, seed: seed(2), factory: factory(), settings: { ref: ref(8) }, nowMs: T0 + YEAR })
    expect(later.drawId).not.toBe(plan.drawId)
    expect(later.reads[1].ref).toEqual(ref(7))
  })

  it("an optional creator cap in [1, 2^24]; nothing else", () => {
    expect(opened("12").plan.terms.maxIssued).toBe(12n)
    expect(opened("1").plan.terms.maxIssued).toBe(1n)
    expect(opened("16777216").plan.terms.maxIssued).toBe(16_777_216n)
    for (const bad of ["0", "16777217", "1.5", "-1", "012"]) expect(() => opened(bad)).toThrow(/capacity/)
    // The pilot takes no cap, and neither release takes the other's factory.
    const s = seed()
    const pf = { ...factory(1n, pilot.policy), address: { script: pilot.factory }, assets: { [pilot.factory + A.FACTORY_TOKEN_HEX]: 1n }, datum: { drawPolicy: pilot.policy, preset: 1n, remaining: 8n, admissionsEnd: T0 + YEAR } }
    expect(() => P.create(pilot, { creator, seed: s, factory: pf, settings: {}, nowMs: T0, maxIssued: "12" })).toThrow(/fixed/)
    expect(() => P.create(ctx, { creator, seed: s, factory: factory(1n), settings: {}, nowMs: T0 })).toThrow(/another draw policy or preset/)
    expect(() => P.create(ctx, { creator, seed: s, factory: factory(2n, "ee".repeat(28)), settings: {}, nowMs: T0 })).toThrow(/another draw policy or preset/)
  })

  it("fills past eight: the ninth ticket, a creator cap, and the last encodable index", () => {
    let { plan: c, node } = opened()
    const receipts: string[] = []
    for (let i = 0; i < 9; i++) {
      const f = P.fill(ctx, { node, order: orderFor(c.drawId), nowMs: T0 + 60_000n })
      ;[node] = utxos(f)
      receipts.push(f.receipt)
    }
    expect(receipts.map(r => A.receiptIndex(c.drawId, r))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(node.lovelace).toBe(3_000_000n + 9n * 5_000_000n)
    // A creator cap of 12 sells exactly 12.
    const capped = opened("12")
    expect(() => P.fill(ctx, { node: nodeAt(capped.node, 11), order: orderFor(capped.plan.drawId), nowMs: T0 })).not.toThrow()
    expect(() => P.fill(ctx, { node: nodeAt(capped.node, 12), order: orderFor(capped.plan.drawId), nowMs: T0 })).toThrow(/sold out/)
    // No cap: index 2^24 - 1 is the last ticket; 2^24 is never encoded.
    const last = P.fill(ctx, { node: nodeAt(node, 16_777_215), order: orderFor(c.drawId), nowMs: T0 })
    expect(last.receipt.slice(52, 58)).toBe("ffffff")
    expect(last.outputs[0].lovelace).toBe(3_000_000n + 16_777_216n * 5_000_000n)
    expect(() => P.fill(ctx, { node: nodeAt(node, 16_777_216), order: orderFor(c.drawId), nowMs: T0 })).toThrow(/sold out/)
    expect(() => A.receiptName(c.drawId, 16_777_216)).toThrow(/does not fit/)
  })

  it("timeout refund of ticket index 10 pays its holder the exact price", () => {
    let { plan: c, pot, node } = opened()
    let receipt: any
    for (let i = 0; i < 11; i++) {
      const f = P.fill(ctx, { node, order: orderFor(c.drawId), nowMs: T0 + 60_000n })
      const out = utxos(f)
      node = out[0]
      receipt = { ...out[1], name: f.receipt }
    }
    const r = P.refund(ctx, { node, pot, receipt, name: receipt.name, nowMs: c.terms.refundAt })
    expect(A.receiptIndex(c.drawId, receipt.name)).toBe(10)
    expect(r.outputs[1]).toMatchObject({ address: buyer, lovelace: 5_000_000n })
    expect(r.outputs[0].lovelace).toBe(3_000_000n + 10n * 5_000_000n)
  })

  it("V2 datums round-trip; a factory decodes only under its own release's shape", () => {
    const { plan } = opened("12")
    const potCbor = serializeData(plan.outputs[0].datum)
    expect(decodeDatum("pot", potCbor)?.terms.maxIssued).toBe(12n)
    const v2 = serializeData(V2.factoryStateV2({ drawPolicy: POLICY }))
    const v1 = serializeData(A.factoryState({ drawPolicy: POLICY, preset: 1n, remaining: 8n, admissionsEnd: 1n }))
    const mesh = (cbor: string) => ({ input: { txHash: "07".repeat(32), outputIndex: 0 }, output: { address: toBech32({ script: FACTORY }), amount: [{ unit: "lovelace", quantity: "2000000" }, { unit: FACTORY + A.FACTORY_TOKEN_HEX, quantity: "1" }], plutusData: cbor } })
    expect(fromMesh(mesh(v2), { policy: POLICY, factory: FACTORY, release: 2 })).toMatchObject({ kind: "factory", datum: { drawPolicy: POLICY, preset: 2n } })
    expect(fromMesh(mesh(v1), { policy: POLICY, factory: FACTORY, release: 2 }).kind).toBeNull()
    expect(fromMesh(mesh(v2), { policy: POLICY, factory: FACTORY, release: 1 }).kind).toBeNull()
    // A preset other than 2 in V2's shape does not re-encode, so it has no role.
    const wrong = serializeData(A.C(POLICY, 3n))
    expect(fromMesh(mesh(wrong), { policy: POLICY, factory: FACTORY, release: 2 }).kind).toBeNull()
  })

  it("the worker fills a ninth order, stops at the creator cap, and still stops the pilot at eight", () => {
    const { plan: c, pot, node } = opened()
    const state = (n: any, terms = c.terms) => ({ pot: { ...pot, datum: { ...pot.datum, terms } }, node: { ...n, datum: { ...n.datum, terms } }, verifies: [], orders: [orderFor(c.drawId)] })
    expect(decide(ctx, state(nodeAt(node, 8)), T0).job).toBe("fill")
    expect(decide(ctx, state(nodeAt(node, 16_777_215)), T0).job).toBe("fill")
    expect(decide(ctx, state(nodeAt(node, 16_777_216)), T0).job).toBe("wait")
    const capped = { ...c.terms, maxIssued: 12n }
    expect(decide(ctx, state(nodeAt(node, 11), capped), T0).job).toBe("fill")
    expect(decide(ctx, state(nodeAt(node, 12), capped), T0).job).toBe("wait")
    const pilotTerms = { ...c.terms, preset: 1, maxIssued: 8n }
    expect(decide(ctx, state(nodeAt(node, 8), pilotTerms), T0).job).toBe("wait")
  })

  it("positions list a V2 receipt past index 8 and drop names beyond the draw's capacity", async () => {
    const { plan: c, pot, node } = opened("12")
    const all = [{ ...pot, kind: "pot" }, { ...nodeAt(node, 12), kind: "node" }]
    const unit = (i: number) => POLICY + A.receiptName(c.drawId, i)
    const provider = {
      fetchAddressUTxOs: async () => [{ input: { txHash: "0a".repeat(32), outputIndex: 0 }, output: { address: toBech32(buyer), amount: [{ unit: "lovelace", quantity: "3000000" }, { unit: unit(10), quantity: "1" }, { unit: unit(12), quantity: "1" }] } }],
    }
    const hex = (await import("../adapters/common.mjs")).addressHex(toBech32(buyer))
    const p = await ownedPositions({ all, provider, addressesHex: [hex], policy: POLICY, phaseOf: () => "sale", now: 0, release: 2 })
    expect(p.receipts.map((r: any) => r.index)).toEqual([10])
    expect(p.nextCursor).toBeNull()
  })
})
