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
const worker = { key: "e0".repeat(28), stake: null }
const T0 = 1_800_000_000_000n
const HOUR = 3_600_000n
const PRICE = 10_000_000n
let txn = 100
const utxos = (plan: any) => { const id = txn++; return plan.outputs.map((o: any, i: number) => ({ ref: ref(id, i), address: o.address, lovelace: o.lovelace, assets: o.assets, datum: o.decoded ?? null })) }
const scriptLovelace = (plan: any, side: "in" | "out") => side === "out"
  ? plan.outputs.filter((o: any) => o.address.script === ctx.policy).reduce((s: bigint, o: any) => s + o.lovelace, 0n)
  : plan.spends.filter((s: any) => s.utxo.address.script === ctx.policy).reduce((s: bigint, x: any) => s + x.utxo.lovelace, 0n)
const keyPaid = (plan: any) => plan.outputs.filter((o: any) => o.address.key).reduce((s: bigint, o: any) => s + o.lovelace, 0n)
const conserved = (plan: any) => expect(scriptLovelace(plan, "out") + keyPaid(plan)).toBe(scriptLovelace(plan, "in"))
const paidTo = (plan: any, a: any) => plan.outputs.filter((o: any) => o.address.key === a.key).reduce((s: bigint, o: any) => s + o.lovelace, 0n)

const factory = { ref: ref(7), address: { script: ctx.factory }, lovelace: 2_000_000n, assets: { [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n }, datum: { drawPolicy: ctx.policy, preset: 3n } }
const params = { pauseNewDraws: false, minSaleMs: 600_000n, maxSaleMs: 2_592_000_000n, minTicketPrice: 1_000_000n }
const settings = (over = {}) => ({ ref: ref(8), datum: { ...params, ...over } })
const seedOf = (address = creator) => ({ ref: ref(1), address, lovelace: 30_000_000n, assets: {}, datum: null })
const terms = (over = {}) => ({ price: PRICE, close: T0 + HOUR, maxIssued: 8, ...over })
const createWith = (over = {}, set = {}, nowMs = T0) => P.create(ctx, { creator, seed: seedOf(), factory, settings: settings(set), nowMs, ...terms(over) })

/** A live draw: its pot and nodes (by h), updated as plans are applied. */
function world(over = {}) {
  const plan = createWith(over)
  const [pot, node] = utxos(plan)
  const w: any = { c: plan, t: plan.terms, pot, byH: new Map([[1, node]]), receipts: [] as any[] }
  w.state = () => {
    const nodes = [...w.byH.values()].sort((a: any, b: any) => a.datum.h - b.datum.h)
    return { pot: w.pot, node: w.byH.get(1) ?? null, nodes, byH: w.byH, orders: [], verifies: [] }
  }
  /** Applies a plan: script outputs replace their pot or node; spent nodes without a successor are gone. */
  w.apply = (plan: any) => {
    conserved(plan)
    const outs = utxos(plan)
    for (const s of plan.spends) if (s.utxo.datum?.h != null) w.byH.delete(s.utxo.datum.h)
    for (const o of outs) {
      if (o.address.script !== ctx.policy) continue
      if (o.datum?.status) w.pot = o
      else if (o.datum?.h != null) w.byH.set(o.datum.h, o)
    }
    return outs
  }
  w.fill = (h: number, buyer: any, rewardee: any = null) => {
    const order = utxos(P.placeOrder(ctx, { terms: w.t, owner: buyer, holder: buyer }))[0]
    const f = P.fill(ctx, { node: w.byH.get(h), order, nowMs: T0 + 60_000n, rewardee })
    const outs = w.apply(f)
    w.receipts.push({ ...outs[1], name: f.receipt })
    return f
  }
  /** Merges every node bottom-up, one batch per transaction. */
  w.mergeAll = (nowMs: bigint) => {
    for (let ready = P.mergeable(w.state()); ready.length; ready = P.mergeable(w.state())) {
      w.apply(P.merge(ctx, { nodes: ready.slice(0, P.BATCH.merge), byH: w.byH, nowMs }))
    }
  }
  return w
}

const proof = { y: [1n, 1n], ySer: "0102".repeat(50), proof: [1n, 1n], disc: -7n, ell: 11n }
const anchor = { ref: ref(50), address: buyers[2], lovelace: 20_000_000n, assets: {} }

describe("SealDraw plans", () => {
  it("refuse a deployment whose magic is not its network's, or that is not V3", () => {
    expect(() => P.context(manifest("preview", 2))).toThrow(/mainnet or preprod/)
    expect(() => P.context(manifest("preprod", 764824073))).toThrow(/magic/)
    expect(() => P.context(manifest("mainnet", 1))).toThrow(/magic/)
    expect(() => P.context({ ...manifest("preprod", 1), release: { blueprintTitles: { ...P.RELEASE_TITLES, verifier: "x" } } })).toThrow(/V3/)
    expect(P.context(manifest("mainnet", 764824073)).network.name).toBe("mainnet")
  })

  it("create: creator-signed, factory referenced, pot and node 1 in validator order", () => {
    const plan = createWith()
    expect(plan.signers).toEqual([creator.key])
    expect(plan.network).toBe("preprod")
    expect(plan.outputs).toHaveLength(2)
    expect(plan.outputs[0].lovelace).toBe(11_000_000n)
    expect(plan.outputs[0].decoded).toMatchObject({ nodes: null, closed: 0 })
    expect(plan.outputs[1].lovelace).toBe(3_000_000n)
    expect(plan.outputs[1].decoded).toMatchObject({ h: 1, held: 0n, funder: null, split: null, frozen: null })
    expect(Object.keys(plan.mint.assets)).toEqual([plan.drawId, A.nodeName(plan.drawId, 1)])
    expect(plan.reads.map((r: any) => r.ref)).toEqual([ref(8), ref(7)])
    expect(plan.terms).toMatchObject({ price: PRICE, close: T0 + HOUR, maxIssued: 8n, sealEnd: T0 + HOUR + 600_000n, refundAt: T0 + HOUR + 600_000n + 604_800_000n, iterations: 1_560_000_000n })
    const shortest = createWith({ close: T0 + 720_000n }, {}, T0 - 1n)
    expect(shortest.validity.fromMs).toBe(T0)
    expect(shortest.terms).toMatchObject({ sealEnd: T0 + 1_320_000n, iterations: 1_560_000_000n })
    expect(() => P.create(ctx, { creator, seed: seedOf(buyers[0]), factory, settings: settings(), nowMs: T0, ...terms() })).toThrow(/creator/)
  })

  it("create: the creator's price (at least 7 ADA), sale length and cap within the bounds", () => {
    const code = (f: () => unknown) => { try { f(); return null } catch (e: any) { return e.code } }
    expect(code(() => createWith({ price: 6_999_999n }))).toBe("invalid_terms")
    expect(createWith({ price: 7_000_000n }).terms.price).toBe(7_000_000n)
    expect(code(() => createWith({ price: 100_000_000_001n }))).toBe("invalid_terms")
    expect(code(() => createWith({ price: 7_500_000n }, { minTicketPrice: 8_000_000n }))).toBe("invalid_terms")
    expect(code(() => createWith({ close: T0 + HOUR + 500n }))).toBe("invalid_terms")
    expect(code(() => createWith({ close: T0 + 600_000n }))).toBe("invalid_terms")
    expect(code(() => createWith({ close: T0 + 30n * 24n * HOUR + 1000n }))).toBe("invalid_terms")
    for (const maxIssued of [0, 2 ** 24 + 1]) expect(code(() => createWith({ maxIssued }))).toBe("invalid_terms")
    expect(createWith({ maxIssued: undefined }).terms.maxIssued).toBe(1n << 24n)
    expect(code(() => createWith({}, { pauseNewDraws: true }))).toBe("wrong_phase")
  })

  it("fill: receipt named by node and index; a capped draw sells out and never splits", () => {
    const w = world()
    for (let i = 0; i < 8; i++) w.fill(1, buyers[i % 3])
    expect(w.byH.get(1).lovelace).toBe(3_000_000n + 8n * PRICE)
    expect(w.receipts.map((r: any) => A.receiptIndex(w.c.drawId, r.name))).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(i => ({ h: 1, i })))
    expect(() => w.fill(1, buyers[0])).toThrow(/sold out/)
    const capped = world()
    expect(() => capped.fill(1, buyers[0], worker)).toThrow(/cannot split/)
    const order = utxos(P.placeOrder(ctx, { terms: capped.t, owner: buyers[0], holder: buyers[0] }))[0]
    expect(() => P.fill(ctx, { node: capped.byH.get(1), order, nowMs: capped.t.close })).toThrow(/past close/)
  })

  it("split: the ticket pays two child deposits and the reward; a node splits once, up to node 511", () => {
    const w = world({ maxIssued: undefined })
    const f = w.fill(1, buyers[0], worker)
    expect(f.split).toEqual([2, 3])
    expect(f.outputs).toHaveLength(5)
    expect(f.outputs[0].decoded).toMatchObject({ h: 1, sold: 1, held: PRICE - 7_000_000n, split: 0 })
    expect(f.outputs[2].decoded).toMatchObject({ h: 2, funder: buyers[0], held: 0n })
    expect(f.outputs[3].decoded).toMatchObject({ h: 3, funder: buyers[0], held: 0n })
    expect(f.outputs[4]).toMatchObject({ address: worker, lovelace: 1_000_000n })
    expect(Object.values(f.mint.assets)).toEqual([1n, 1n, 1n])
    expect(() => w.fill(1, buyers[1], worker)).toThrow(/cannot split/)
    // A dusty refund (price − 7 ADA below 1 ADA) is never created.
    expect(() => world({ maxIssued: undefined, price: 7_500_000n }).fill(1, buyers[0], worker)).toThrow(/cannot split/)
    expect(A.canSplitAt(511)).toBe(true)
    expect(A.canSplitAt(512)).toBe(false)
  })

  it("fill target spreads tickets over open leaves; split when orders outnumber them", () => {
    const w = world({ maxIssued: undefined })
    expect(P.shouldSplit(w.state(), w.byH.get(1), 1)).toBe(false)
    expect(P.shouldSplit(w.state(), w.byH.get(1), 2)).toBe(true)
    w.fill(1, buyers[0], worker)
    expect(P.fillTarget(w.state()).datum.h).toBe(2)
    w.fill(2, buyers[1])
    expect(P.fillTarget(w.state()).datum.h).toBe(3)
    w.fill(3, buyers[2])
    expect(P.fillTarget(w.state()).datum.h).toBe(2)
  })

  it("cancel returns the entire order, even a malformed one, to its owner only", () => {
    const bad = { ref: ref(9), address: { script: ctx.policy }, lovelace: 9_500_000n, assets: {}, datum: { drawId: "00", owner: buyers[1], holder: buyers[2] } }
    const plan = P.cancel(ctx, { order: bad })
    expect(plan.outputs[0]).toMatchObject({ address: buyers[1], lovelace: 9_500_000n })
    expect(plan.signers).toEqual([buyers[1].key])
    const w = world()
    expect(() => P.cancel(ctx, { order: { ...w.byH.get(1), datum: { owner: buyers[0] } } })).toThrow(/draw token/)
  })

  it("payout path on a tree: merge bottom-up, verify, settle, claim by path, sweep to the winner, reclaim", () => {
    const w = world({ maxIssued: undefined })
    w.fill(1, buyers[0], worker) // node 1's ticket 0 splits it
    w.fill(2, buyers[1])
    w.fill(2, buyers[2])
    w.fill(1, buyers[1])
    const t = w.t
    w.apply(P.contribute(ctx, { node: w.byH.get(3), nonce: "11".repeat(32), nowMs: t.close }))
    expect(() => P.merge(ctx, { nodes: [w.byH.get(1)], byH: w.byH, nowMs: t.sealEnd })).toThrow(/frozen first/)
    expect(() => P.merge(ctx, { nodes: [w.byH.get(2)], byH: w.byH, nowMs: t.sealEnd - 1n })).toThrow(/seal end/)
    expect(() => P.merge(ctx, { nodes: [w.byH.get(2), w.byH.get(1)], byH: w.byH, nowMs: t.sealEnd })).toThrow(/children before/)
    const planned = P.plannedRoot(ctx, w.state())
    w.mergeAll(t.sealEnd)
    expect(w.byH.get(1).datum.frozen).toMatchObject({ left: 2, right: 0, nodes: 3 })
    const { root, total } = P.transcriptOf(ctx, w.byH.get(1))
    expect({ root, total }).toEqual(planned)
    expect(total).toBe(4)
    const b = P.begin(ctx, { pot: w.pot, node: w.byH.get(1), anchor, proof, nowMs: t.sealEnd })
    expect(b.verify).toMatchObject({ root, total: 4 })
    let [verify] = utxos(b)
    verify = { ...verify, datum: { ...verify.datum, phase: { kind: "done" } } }
    const s = P.settle(ctx, { pot: w.pot, verify, node: w.byH.get(1), nowMs: t.sealEnd + 60_000n })
    expect(s.outputs[0].decoded).toMatchObject({ nodes: 3 })
    ;[w.pot] = utxos(s)
    // Pre-order: node 1's tickets, then node 2's.
    const order: [number, number][] = [[1, 0], [1, 1], [2, 0], [2, 1]]
    const frozen = new Map([...w.byH].map(([h, u]: any) => [h, u.datum]))
    order.forEach(([h, i], wi) => expect(A.locate(wi, frozen)).toEqual({ h, i }))
    expect(order.map(([h], wi) => A.offsetOf(h, frozen) + BigInt(order[wi][1]))).toEqual([0n, 1n, 2n, 3n])
    const holderOf = ([h, i]: [number, number]) => w.receipts.find((r: any) => r.name === A.receiptName(w.c.drawId, h, i))
    const win = holderOf(order[s.winner])
    const loser = holderOf(order[(s.winner + 1) % 4])
    expect(() => P.claim(ctx, { pot: w.pot, receipt: loser, byH: w.byH })).toThrow(/winning/)
    const cl = P.claim(ctx, { pot: w.pot, receipt: win, byH: w.byH })
    expect(cl.reads.map((u: any) => u.datum.h)).toEqual(order[s.winner][0] === 1 ? [1] : [1, 2])
    expect(cl.outputs[1]).toMatchObject({ address: win.address, lovelace: 3_000_000n })
    w.apply(cl)
    // Sweeps: all ticket money (4 × 10 ADA less the 1 ADA reward) to the winner, node 1's deposit to the creator.
    let toWinner = 0n, toCreator = 0n
    while (w.byH.size) {
      const sw = P.sweep(ctx, { pot: w.pot, nodes: [...w.byH.values()].slice(0, 2) })
      toWinner += paidTo(sw, win.address)
      toCreator += paidTo(sw, creator)
      w.apply(sw)
    }
    expect(toWinner + 3_000_000n).toBe(A.prizeAt(PRICE, 4, 1))
    expect(toWinner).toBe(4n * PRICE - 1_000_000n)
    expect(toCreator).toBe(3_000_000n)
    expect(w.pot.datum).toMatchObject({ nodes: 3, closed: 3 })
    expect(P.burnLosing(ctx, { pot: w.pot, receipt: loser, name: loser.name }).mint.assets).toEqual({ [loser.name]: -1n })
    expect(P.reclaim(ctx, { pot: w.pot }).outputs[0]).toMatchObject({ address: creator, lovelace: 8_000_000n })
  })

  it("refund path on a tree: the split ticket refunds less 7 ADA and its buyer gets both deposits back", () => {
    const w = world({ maxIssued: undefined })
    w.fill(1, buyers[0], worker)
    w.fill(3, buyers[1])
    const t = w.t
    const back = new Map<string, bigint>()
    const add = (plan: any) => { for (const b of [creator, ...buyers]) back.set(b.key, (back.get(b.key) ?? 0n) + paidTo(plan, b)) }
    for (const rc of w.receipts) {
      const at = A.receiptIndex(w.c.drawId, rc.name)!
      expect(() => P.refund(ctx, { node: w.byH.get(at.h), pot: w.pot, receipt: rc, name: rc.name, nowMs: t.refundAt - 1n })).toThrow()
      const f = P.refund(ctx, { node: w.byH.get(at.h), pot: w.pot, receipt: rc, name: rc.name, nowMs: t.refundAt })
      expect(f.amount).toBe(at.h === 1 ? PRICE - 7_000_000n : PRICE)
      add(f)
      w.apply(f)
    }
    expect(() => P.close(ctx, { pot: w.pot, nodes: [w.byH.get(2)], nowMs: t.refundAt })).toThrow(/after the count/)
    w.mergeAll(t.refundAt)
    w.apply(P.count(ctx, { pot: w.pot, node: w.byH.get(1) }))
    expect(w.pot.datum.nodes).toBe(3)
    const cl = P.close(ctx, { pot: w.pot, nodes: P.closable(w.state()), nowMs: t.refundAt })
    add(cl)
    w.apply(cl)
    expect(back.get(buyers[0].key)).toBe(PRICE - 1_000_000n)
    expect(back.get(buyers[1].key)).toBe(PRICE)
    expect(back.get(creator.key)).toBe(3_000_000n)
    expect(P.reclaim(ctx, { pot: w.pot }).outputs[0].lovelace).toBe(11_000_000n)
  })

  it("verification cannot start before seal end, at R, or with no tickets", () => {
    const empty = world()
    empty.mergeAll(empty.t.sealEnd)
    expect(() => P.begin(ctx, { pot: empty.pot, node: empty.byH.get(1), anchor, proof, nowMs: empty.t.sealEnd })).toThrow(/no tickets/)
    const w = world()
    w.fill(1, buyers[0])
    w.mergeAll(w.t.sealEnd)
    const node = w.byH.get(1)
    expect(() => P.begin(ctx, { pot: w.pot, node, anchor, proof, nowMs: w.t.sealEnd - 1n })).toThrow(/window/)
    expect(() => P.begin(ctx, { pot: w.pot, node, anchor, proof, nowMs: w.t.refundAt })).toThrow(/window/)
    expect(P.begin(ctx, { pot: w.pot, node, anchor, proof, nowMs: w.t.refundAt - 1n }).validity.untilMs).toBe(w.t.refundAt)
  })
})
