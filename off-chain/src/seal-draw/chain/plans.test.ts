// Offline lifecycle over the plans: each plan's outputs become the next
// UTxOs, and lovelace is conserved per draw. Validator acceptance of the same
// shapes is covered by on-chain/lib/seal_draw/draw.test.ak; this file checks
// that the builder side produces those shapes. No chain is involved.
import { describe, expect, it } from "vitest"
import * as A from "./abi.mjs"
import * as P from "./plans.mjs"

const manifest = (network: string, magic: number) => ({
  network, magic, drawPolicy: "ab".repeat(28), factoryHash: "fa".repeat(28), verifierHash: "cd".repeat(28),
  timing: { sealMs: "600000", settleMs: "604800000", rate: "2600000" },
  release: { blueprintTitles: P.RELEASE_TITLES },
})
const ctx = P.context(manifest("preprod", 1))
const ref = (n: number, ix = 0) => ({ txHash: n.toString(16).padStart(64, "0"), outputIndex: ix })
const creator = { key: "c1".repeat(28), stake: "c2".repeat(28) }
const buyers = [1, 2, 3].map(i => ({ key: `b${i}`.repeat(28), stake: null }))
const T0 = 1_800_000_000_000n
const HOUR = 3_600_000n
const PRICE = 5_000_000n
let txn = 100
const utxos = (plan: any) => { const id = txn++; return plan.outputs.map((o: any, i: number) => ({ ref: ref(id, i), address: o.address, lovelace: o.lovelace, assets: o.assets, datum: o.decoded ?? null })) }
const scriptLovelace = (plan: any, side: "in" | "out") => side === "out"
  ? plan.outputs.filter((o: any) => o.address.script === ctx.policy).reduce((s: bigint, o: any) => s + o.lovelace, 0n)
  : plan.spends.filter((s: any) => s.utxo.address.script === ctx.policy).reduce((s: bigint, x: any) => s + x.utxo.lovelace, 0n)
const keyPaid = (plan: any) => plan.outputs.filter((o: any) => o.address.key).reduce((s: bigint, o: any) => s + o.lovelace, 0n)

const factory = { ref: ref(7), address: { script: ctx.factory }, lovelace: 2_000_000n, assets: { [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n }, datum: { drawPolicy: ctx.policy, preset: 3n } }
const params = { pauseNewDraws: false, minSaleMs: 600_000n, maxSaleMs: 2_592_000_000n, minTicketPrice: 1_000_000n }
const settings = (over = {}) => ({ ref: ref(8), datum: { ...params, ...over } })
const seedOf = (address = creator) => ({ ref: ref(1), address, lovelace: 30_000_000n, assets: {}, datum: null })
const terms = (over = {}) => ({ price: PRICE, close: T0 + HOUR, maxIssued: 8, ...over })
const createWith = (over = {}, set = {}, nowMs = T0) => P.create(ctx, { creator, seed: seedOf(), factory, settings: settings(set), nowMs, ...terms(over) })
function opened(over = {}) {
  const plan = createWith(over)
  const [pot, node] = utxos(plan)
  return { plan, pot, node }
}
function sold(k: number, over = {}) {
  let { plan: c, pot, node } = opened(over)
  const receipts: any[] = []
  for (let i = 0; i < k; i++) {
    const order = utxos(P.placeOrder(ctx, { terms: c.terms, owner: buyers[i % 3], holder: buyers[i % 3] }))[0]
    const f = P.fill(ctx, { node, order, nowMs: T0 + 60_000n })
    // Conservation: the order's price + receipt ADA becomes the price in the node and the receipt ADA.
    expect(scriptLovelace(f, "out") + keyPaid(f)).toBe(scriptLovelace(f, "in"))
    ;[node] = utxos(f).slice(0, 1)
    receipts.push({ ...utxos(f)[1], name: f.receipt })
  }
  return { c, pot, node, receipts }
}

describe("SealDraw plans", () => {
  it("refuse a deployment whose magic is not its network's, or that is not V3", () => {
    expect(() => P.context(manifest("preview", 2))).toThrow(/mainnet or preprod/)
    expect(() => P.context(manifest("preprod", 764824073))).toThrow(/magic/)
    expect(() => P.context(manifest("mainnet", 1))).toThrow(/magic/)
    expect(() => P.context({ ...manifest("preprod", 1), release: { blueprintTitles: { ...P.RELEASE_TITLES, verifier: "x" } } })).toThrow(/V3/)
    expect(P.context(manifest("mainnet", 764824073)).network.name).toBe("mainnet")
  })

  it("create: creator-signed, factory referenced, outputs in validator order", () => {
    const { plan } = opened()
    expect(plan.signers).toEqual([creator.key])
    expect(plan.network).toBe("preprod")
    expect(plan.outputs).toHaveLength(2)
    expect(plan.outputs[0].lovelace).toBe(11_000_000n)
    expect(plan.outputs[1].lovelace).toBe(3_000_000n)
    expect(plan.reads.map((r: any) => r.ref)).toEqual([ref(8), ref(7)])
    expect(plan.spends.map((s: any) => s.utxo.ref)).toEqual([ref(1)])
    expect(plan.terms).toMatchObject({ price: PRICE, close: T0 + HOUR, maxIssued: 8n, sealEnd: T0 + HOUR + 600_000n, refundAt: T0 + HOUR + 600_000n + 604_800_000n, iterations: 1_560_000_000n })
    // The sale is measured from the transaction's first valid second. With the
    // 10-minute floor every production sale is longer than W, so it gets the window.
    const shortest = createWith({ close: T0 + 720_000n }, {}, T0 - 1n)
    expect(shortest.validity.fromMs).toBe(T0)
    expect(shortest.terms).toMatchObject({ sealEnd: T0 + 1_320_000n, iterations: 1_560_000_000n })
    expect(plan.validity.untilMs! <= plan.terms.close - 600_000n).toBe(true)
    expect(() => P.create(ctx, { creator, seed: seedOf(buyers[0]), factory, settings: settings(), nowMs: T0, ...terms() })).toThrow(/creator/)
    const other = { ...factory, datum: { drawPolicy: "ee".repeat(28), preset: 3n } }
    expect(() => P.create(ctx, { creator, seed: seedOf(), factory: other, settings: settings(), nowMs: T0, ...terms() })).toThrow(/another draw policy/)
  })

  it("create: the creator's price, sale length and cap within the bounds", () => {
    const code = (f: () => unknown) => { try { f(); return null } catch (e: any) { return e.code } }
    expect(code(() => createWith({ price: 999_999n }))).toBe("invalid_terms")
    expect(code(() => createWith({ price: 100_000_000_001n }))).toBe("invalid_terms")
    expect(createWith({ price: 100_000_000_000n }).terms.price).toBe(100_000_000_000n)
    expect(code(() => createWith({ price: 1_500_000n }, { minTicketPrice: 2_000_000n }))).toBe("invalid_terms")
    expect(code(() => createWith({ close: T0 + HOUR + 500n }))).toBe("invalid_terms")
    expect(code(() => createWith({ close: T0 + 600_000n }))).toBe("invalid_terms")
    expect(createWith({ close: T0 + 602_000n }).validity.untilMs).toBe(T0 + 2_000n)
    expect(code(() => createWith({ close: T0 + 30n * 24n * HOUR + 1000n }))).toBe("invalid_terms")
    expect(code(() => createWith({ close: T0 + 2n * HOUR }, { maxSaleMs: HOUR }))).toBe("invalid_terms")
    expect(code(() => createWith({ close: T0 + HOUR }, { minSaleMs: 2n * HOUR }))).toBe("invalid_terms")
    for (const maxIssued of [0, 2 ** 24 + 1]) expect(code(() => createWith({ maxIssued }))).toBe("invalid_terms")
    expect(createWith({ maxIssued: undefined }).terms.maxIssued).toBe(1n << 24n)
    expect(code(() => createWith({}, { pauseNewDraws: true }))).toBe("wrong_phase")
  })

  it("orders hold exactly the draw's price plus the receipt ADA", () => {
    const { plan } = opened({ price: 7_500_000n })
    const o = P.placeOrder(ctx, { terms: plan.terms, owner: buyers[0], holder: buyers[1] })
    expect(o.outputs[0]).toMatchObject({ address: { script: ctx.policy }, lovelace: 10_500_000n })
    expect(o.outputs[0].decoded).toEqual({ drawId: plan.drawId, owner: buyers[0], holder: buyers[1] })
    const { c, node } = sold(1, { price: 7_500_000n })
    expect(node.lovelace).toBe(3_000_000n + 7_500_000n)
    const underpaid = { ...utxos(P.placeOrder(ctx, { terms: c.terms, owner: buyers[0], holder: buyers[0] }))[0], lovelace: 10_499_999n }
    expect(() => P.fill(ctx, { node, order: underpaid, nowMs: T0 })).toThrow(/cannot be filled/)
  })

  it("fill: permissionless, receipt to holder, node + price, closes at close and at the cap", () => {
    const { c, node, receipts } = sold(8)
    expect(node.lovelace).toBe(3_000_000n + 8n * 5_000_000n)
    expect(receipts.map(r => A.receiptIndex(c.drawId, r.name))).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    const order = utxos(P.placeOrder(ctx, { terms: c.terms, owner: buyers[0], holder: buyers[0] }))[0]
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
    const proof = { y: [1n, 1n], ySer: "0102".repeat(50), proof: [1n, 1n], disc: -7n, ell: 11n }
    const b = P.begin(ctx, { pot, node, anchor, proof, nowMs: t.sealEnd })
    expect(b.outputs[0].lovelace).toBe(12_000_000n)
    expect(b.verify.root).toBe(A.transcriptRoot(1, ctx.policy, c.drawId, node.datum.frozen, 3))
    expect(b.verify.phase).toEqual({ kind: "encode" })
    expect(b.verifier).toBeNull()
    let [verify] = utxos(b)
    const next = { ...verify.datum, phase: { kind: "disc", counter: 0, rounds: 0 } }
    const pr = P.progress(ctx, { verify, pot, step: { n: 0, hints: [] }, next, nowMs: t.sealEnd })
    // The verifier runs as a zero withdrawal; the Verify output keeps its value and token.
    expect(pr.verifier).toMatchObject({ hash: ctx.verifier })
    expect(pr.outputs[0]).toMatchObject({ lovelace: verify.lovelace, assets: verify.assets, decoded: next })
    expect(() => P.progress(ctx, { verify, pot, step: { n: 0, hints: [] }, next, nowMs: t.refundAt })).toThrow(/window/)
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
    const proof = { y: [1n, 1n], ySer: "0102".repeat(50), proof: [1n, 1n], disc: -7n, ell: 11n }
    const frozen = utxos(P.merge(ctx, { node, nowMs: c.terms.sealEnd }))[0]
    expect(() => P.begin(ctx, { pot, node: frozen, anchor, proof, nowMs: c.terms.sealEnd })).toThrow(/no tickets/)
    const s3 = sold(1)
    const f3 = utxos(P.merge(ctx, { node: s3.node, nowMs: s3.c.terms.sealEnd }))[0]
    expect(() => P.begin(ctx, { pot: s3.pot, node: f3, anchor, proof, nowMs: s3.c.terms.sealEnd - 1n })).toThrow(/window/)
    expect(() => P.begin(ctx, { pot: s3.pot, node: f3, anchor, proof, nowMs: s3.c.terms.refundAt })).toThrow(/window/)
    expect(P.begin(ctx, { pot: s3.pot, node: f3, anchor, proof, nowMs: s3.c.terms.refundAt - 1n }).validity.untilMs).toBe(s3.c.terms.refundAt)
  })
})
