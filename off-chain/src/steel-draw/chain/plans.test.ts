// Offline lifecycle over the plans: each plan's outputs become the next
// UTxOs, and lovelace is conserved per draw. Validator acceptance of the same
// shapes is covered by on-chain/lib/steel_draw/draw.test.ak; this file checks
// that the builder side produces those shapes. No chain is involved.
import { describe, expect, it } from "vitest"
import * as A from "./abi.mjs"
import * as P from "./plans.mjs"

const ctx = P.context({ network: "preprod", magic: 1, drawPolicy: "ab".repeat(28), factoryHash: "fa".repeat(28) })
const ref = (n: number, ix = 0) => ({ txHash: n.toString(16).padStart(64, "0"), outputIndex: ix })
const creator = { key: "c1".repeat(28), stake: "c2".repeat(28) }
const buyers = [1, 2, 3].map(i => ({ key: `b${i}`.repeat(28), stake: null }))
const T0 = 1_800_000_000_000n
let txn = 100
const utxos = (plan: any) => { const id = txn++; return plan.outputs.map((o: any, i: number) => ({ ref: ref(id, i), address: o.address, lovelace: o.lovelace, assets: o.assets, datum: o.decoded ?? null })) }
const scriptLovelace = (plan: any, side: "in" | "out") => side === "out"
  ? plan.outputs.filter((o: any) => o.address.script === ctx.policy).reduce((s: bigint, o: any) => s + o.lovelace, 0n)
  : plan.spends.filter((s: any) => s.utxo.address.script === ctx.policy).reduce((s: bigint, x: any) => s + x.utxo.lovelace, 0n)
const keyPaid = (plan: any) => plan.outputs.filter((o: any) => o.address.key).reduce((s: bigint, o: any) => s + o.lovelace, 0n)

function factory(remaining = 8n) {
  const state = { drawPolicy: ctx.policy, preset: 1n, remaining, admissionsEnd: T0 + 604_800_000n }
  return { ref: ref(7), address: { script: ctx.factory }, lovelace: 2_000_000n, assets: { [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n }, datum: state }
}
function opened() {
  const seed = { ref: ref(1), address: creator, lovelace: 30_000_000n, assets: {}, datum: null }
  const plan = P.create(ctx, { creator, seed, factory: factory(), settings: { ref: ref(8) }, nowMs: T0 })
  const [pot, node, fac] = utxos(plan)
  return { plan, pot, node, fac }
}
function sold(k: number) {
  let { plan: c, pot, node } = opened()
  const receipts: any[] = []
  for (let i = 0; i < k; i++) {
    const order = utxos(P.placeOrder(ctx, { drawId: c.drawId, owner: buyers[i % 3], holder: buyers[i % 3] }))[0]
    const f = P.fill(ctx, { node, order, nowMs: T0 + 60_000n })
    // Conservation: the order's 8 tADA becomes 5 in the node and 3 in the receipt.
    expect(scriptLovelace(f, "out") + keyPaid(f)).toBe(scriptLovelace(f, "in"))
    ;[node] = utxos(f).slice(0, 1)
    receipts.push({ ...utxos(f)[1], name: f.receipt })
  }
  return { c, pot, node, receipts }
}

describe("steel draw plans", () => {
  it("refuse any deployment that is not Preprod magic 1", () => {
    expect(() => P.context({ network: "preview", magic: 2 })).toThrow(/Preprod-only/)
    expect(() => P.context({ network: "preprod", magic: 42 })).toThrow(/Preprod-only/)
  })

  it("create: creator-signed, factory decremented, outputs in validator order", () => {
    const { plan, fac } = opened()
    expect(plan.signers).toEqual([creator.key])
    expect(plan.outputs[0].lovelace).toBe(11_000_000n)
    expect(plan.outputs[1].lovelace).toBe(3_000_000n)
    expect(fac.datum.remaining).toBe(7n)
    expect(plan.terms.close).toBe(T0 + 900_000n)
    expect(plan.validity.untilMs! <= plan.terms.close).toBe(true)
    expect(() => P.create(ctx, { creator, seed: { ref: ref(1), address: buyers[0], lovelace: 1n, assets: {} }, factory: factory(), settings: {}, nowMs: T0 })).toThrow(/creator/)
    expect(() => P.create(ctx, { creator, seed: { ref: ref(1), address: creator, lovelace: 1n, assets: {} }, factory: factory(0n), settings: {}, nowMs: T0 })).toThrow(/exhausted/)
  })

  it("fill: permissionless, receipt to holder, node + 5, closes at C and at 8", () => {
    const { c, node, receipts } = sold(8)
    expect(node.lovelace).toBe(3_000_000n + 8n * 5_000_000n)
    expect(receipts.map(r => A.receiptIndex(c.drawId, r.name))).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    const order = utxos(P.placeOrder(ctx, { drawId: c.drawId, owner: buyers[0], holder: buyers[0] }))[0]
    expect(() => P.fill(ctx, { node, order, nowMs: T0 + 60_000n })).toThrow(/sold out/)
    const fresh = opened()
    expect(() => P.fill(ctx, { node: fresh.node, order, nowMs: fresh.plan.terms.close })).toThrow(/past close/)
  })

  it("cancel returns the entire order, even a malformed one, to its owner only", () => {
    const bad = { ref: ref(9), address: { script: ctx.policy }, lovelace: 9_500_000n, assets: {}, datum: { drawId: "00", owner: buyers[1], holder: buyers[2] } }
    const plan = P.cancel(ctx, { order: bad })
    expect(plan.outputs[0]).toMatchObject({ address: buyers[1], lovelace: 9_500_000n })
    expect(plan.signers).toEqual([buyers[1].key])
    const { node } = opened()
    expect(() => P.cancel(ctx, { order: { ...node, datum: { owner: buyers[0] } } })).toThrow(/draw token/)
  })

  it("settlement path: optional contribution, freeze, verify, settle, sweep, claim, burn, reclaim", () => {
    let { c, pot, node, receipts } = sold(3)
    const t = c.terms
    const k = P.contribute(ctx, { node, nonce: "11".repeat(32), nowMs: t.close })
    ;[node] = utxos(k)
    expect(node.datum.contributions).toBe(1)
    expect(() => P.contribute(ctx, { node, nonce: "11".repeat(32), nowMs: t.sealEnd })).toThrow()
    expect(() => P.merge(ctx, { node, nowMs: t.sealEnd - 1n })).toThrow()
    ;[node] = utxos(P.merge(ctx, { node, nowMs: t.sealEnd }))
    const anchor = { ref: ref(50), address: buyers[2], lovelace: 20_000_000n, assets: {} }
    const proof = { y: [1n, 1n], proof: [1n, 1n], disc: -7n, ell: 11n }
    const b = P.begin(ctx, { pot, node, anchor, proof, nowMs: t.sealEnd })
    expect(b.outputs[0].lovelace).toBe(12_000_000n)
    expect(b.verify.root).toBe(A.transcriptRoot(1, ctx.policy, c.drawId, node.datum.frozen, 3))
    let [verify] = utxos(b)
    verify = { ...verify, datum: { ...verify.datum, phase: { kind: "done" } } }
    const s = P.settle(ctx, { pot, verify, node, nowMs: t.sealEnd + 60_000n })
    expect(s.outputs[1]).toMatchObject({ address: buyers[2], lovelace: 12_000_000n })
    ;[pot] = utxos(s)
    const sw = P.sweep(ctx, { pot, node })
    expect(scriptLovelace(sw, "out") + keyPaid(sw)).toBe(scriptLovelace(sw, "in"))
    ;[pot] = utxos(sw)
    expect(pot.lovelace).toBe(8_000_000n + 3_000_000n + 15_000_000n)
    const win = receipts[s.winner]
    expect(() => P.claim(ctx, { pot, receipt: receipts[(s.winner + 1) % 3] })).toThrow(/winning/)
    const cl = P.claim(ctx, { pot, receipt: win })
    expect(cl.outputs[1]).toMatchObject({ address: win.address, lovelace: 18_000_000n })
    expect(cl.signers).toEqual([win.address.key])
    ;[pot] = utxos(cl)
    const loser = receipts[(s.winner + 1) % 3]
    expect(P.burnLosing(ctx, { pot, receipt: loser, name: loser.name }).mint.assets).toEqual({ [loser.name]: -1n })
    const r = P.reclaim(ctx, { pot })
    expect(r.outputs[0]).toMatchObject({ address: creator, lovelace: 8_000_000n })
  })

  it("timeout path: refunds from R, close, reclaim seed and deposits", () => {
    let { c, pot, node, receipts } = sold(2)
    const t = c.terms
    expect(() => P.refund(ctx, { node, pot, receipt: receipts[0], name: receipts[0].name, nowMs: t.refundAt - 1n })).toThrow()
    for (const rc of receipts) {
      const f = P.refund(ctx, { node, pot, receipt: rc, name: rc.name, nowMs: t.refundAt })
      expect(f.outputs[1]).toMatchObject({ address: rc.address, lovelace: 5_000_000n })
      ;[node] = utxos(f)
    }
    expect(node.lovelace).toBe(3_000_000n)
    const cl = P.close(ctx, { pot, node, nowMs: t.refundAt })
    expect(cl.outputs[1]).toMatchObject({ address: creator, lovelace: 3_000_000n })
    ;[pot] = utxos(cl)
    expect(P.reclaim(ctx, { pot }).outputs[0].lovelace).toBe(11_000_000n)
  })

  it("verification cannot start before seal end, at R, or with no tickets", () => {
    const { plan: c, pot, node } = opened()
    const anchor = { ref: ref(50), address: buyers[2], lovelace: 20_000_000n, assets: {} }
    const proof = { y: [1n, 1n], proof: [1n, 1n], disc: -7n, ell: 11n }
    const frozen = utxos(P.merge(ctx, { node, nowMs: c.terms.sealEnd }))[0]
    expect(() => P.begin(ctx, { pot, node: frozen, anchor, proof, nowMs: c.terms.sealEnd })).toThrow(/no tickets/)
    const s3 = sold(1)
    const f3 = utxos(P.merge(ctx, { node: s3.node, nowMs: s3.c.terms.sealEnd }))[0]
    expect(() => P.begin(ctx, { pot: s3.pot, node: f3, anchor, proof, nowMs: s3.c.terms.sealEnd - 1n })).toThrow(/window/)
    expect(() => P.begin(ctx, { pot: s3.pot, node: f3, anchor, proof, nowMs: s3.c.terms.refundAt })).toThrow(/window/)
    expect(P.begin(ctx, { pot: s3.pot, node: f3, anchor, proof, nowMs: s3.c.terms.refundAt - 1n }).validity.untilMs).toBe(s3.c.terms.refundAt)
  })
})
