// Transaction plans for every SealDraw V3 action (spec/sealdraw-v3.md).
// A plan is pure data: which UTxOs are spent (with which redeemer) or read,
// what is minted, the outputs the validator checks *by index*, the required
// signers, the validity window in POSIX ms and the network it is for.
// mesh.mjs turns a plan into a MeshJS 2.0.1 transaction; the wallet adds fee
// inputs and change after the planned outputs, so planned indexes stay fixed.
//
// Inputs are decoded UTxOs: { ref: {txHash, outputIndex}, address, lovelace,
// assets: {policy+name: qty}, datum } where `address` is { key, stake } for a
// key address or { script } for a script address, and `datum` is the decoded
// Pot / Node / Order / Verify / Factory object (decode.mjs).
import * as A from "./abi.mjs"

const { PRESET, BOUNDS } = A
export const TX_TTL_MS = 180_000n

const unit = (policy, name) => policy + name
const fail = msg => { throw Object.assign(Error(msg), { code: "wrong_phase" }) }
const refuse = msg => { throw Object.assign(Error(msg), { code: "invalid_terms" }) }
const need = (cond, msg) => { if (!cond) fail(msg) }
const sameAddr = (a, b) => a.key === b.key && (a.stake ?? null) === (b.stake ?? null)

function scriptOut(ctx, name, lovelace, datum, encode) {
  return { address: { script: ctx.policy }, lovelace: BigInt(lovelace), assets: { [unit(ctx.policy, name)]: 1n }, datum: encode(datum), decoded: datum }
}
const pay = (address, lovelace) => ({ address, lovelace: BigInt(lovelace), assets: {}, datum: null })
const { TREE } = A
const nodeLovelace = n => PRESET.nodeDeposit + BigInt(n.held)
const potOut = (ctx, pot, lovelace) => scriptOut(ctx, pot.terms.drawId, lovelace, pot, x => A.potData(x.terms, x.status, x.nodes, x.closed))
const nodeOut = (ctx, node) => scriptOut(ctx, A.nodeName(node.terms.drawId, node.h), nodeLovelace(node), node, x => A.nodeData(x.terms, x))
/** A new, empty node h; `funder` paid its deposit (null: the creator). */
export const newNode = (ctx, terms, h, funder) => ({
  terms, h, sold: 0, refunded: 0, held: 0n, acc: A.acc0(ctx.magic, ctx.policy, terms.drawId, h), contributions: 0,
  funder, split: null, frozen: null,
})
const termsKey = t => JSON.stringify(A.termsData(t), (_, v) => typeof v === "bigint" ? v.toString() : v)
const sameTerms = (a, b) => termsKey(a) === termsKey(b)

function holds(ctx, u, name) { return (u.assets[unit(ctx.policy, name)] ?? 0n) === 1n }
function isPot(ctx, u) { return u.address.script === ctx.policy && u.datum?.status && holds(ctx, u, u.datum.terms.drawId) }
function isNode(ctx, u) { return u.address.script === ctx.policy && "sold" in (u.datum ?? {}) && holds(ctx, u, A.nodeName(u.datum.terms.drawId, u.datum.h)) }
const nodeOf = (ctx, byH, t, h) => {
  const u = byH.get(h)
  need(u && isNode(ctx, u) && u.datum.h === h && sameTerms(u.datum.terms, t), "node " + h + " of this draw is not available")
  return u
}
const mintOf = (ctx, assets, redeemer) => ({ policy: ctx.policy, assets, redeemer })
const ttl = (from, until) => ({ fromMs: from == null ? null : BigInt(from), untilMs: until == null ? null : BigInt(until) })
const min = (a, b) => (a < b ? a : b)
const max = (a, b) => (a > b ? a : b)
/** Every plan names its network; mesh.mjs refuses to build it for another. */
const plan = (ctx, p) => ({ network: ctx.network.name, verifier: null, ...p })

/** Blueprint titles of the V3 scripts, as a deployment record names them. */
export const RELEASE_TITLES = Object.freeze({
  draw: "seal_draw.seal_draw", factory: "seal_draw_factory.seal_draw_factory", verifier: "seal_draw_verifier.seal_draw_verifier",
})

/**
 * ctx: { network, policy, factory, verifier, magic, timing } from the
 * deployment manifest (manifest.mjs). The manifest's magic must be its
 * network's, so nothing is built for one network with another's transcript.
 */
export function context(manifest) {
  const net = A.networkOf(manifest?.network)
  need(Number(manifest.magic) === net.magic, "manifest magic does not match its network")
  const t = manifest.release?.blueprintTitles
  need(t?.draw === RELEASE_TITLES.draw && t.factory === RELEASE_TITLES.factory && t.verifier === RELEASE_TITLES.verifier, "not a SealDraw V3 deployment")
  return {
    network: net, policy: manifest.drawPolicy, factory: manifest.factoryHash, verifier: manifest.verifierHash,
    magic: net.magic, timing: A.timingOf(manifest.timing),
  }
}

/**
 * The bounds a creator's terms must meet: the validator's hard bounds,
 * narrowed by Settings (draw.ak create). `settings` is the decoded Settings
 * params (decode.mjs).
 */
export function bounds(settings) {
  return {
    minPrice: max(BOUNDS.minPrice, BigInt(settings.minTicketPrice)), maxPrice: BOUNDS.maxPrice,
    minSaleMs: max(BOUNDS.minSaleMs, BigInt(settings.minSaleMs)), maxSaleMs: min(BOUNDS.maxSaleMs, BigInt(settings.maxSaleMs)),
    maxTickets: BOUNDS.maxTickets, paused: Boolean(settings.pauseNewDraws),
  }
}

// ---------- Create: creator signs; the factory is referenced ----------
/**
 * `price` (lovelace), `close` (POSIX ms, a whole second) and `maxIssued`
 * (optional, 1..2^24) are the creator's choice. The sale must last at least
 * the minimum from the latest moment the transaction can land, and at most
 * the maximum from the earliest; the validity window is cut to fit.
 */
export function create(ctx, { creator, seed, factory, settings, nowMs, price, close, maxIssued }) {
  need(seed.address.key && sameAddr(seed.address, creator), "the seed must be the creator's own key input")
  need(creator.key && !creator.script, "creator must be a key address")
  need(factory.address.script === ctx.factory && (factory.assets[unit(ctx.factory, A.FACTORY_TOKEN_HEX)] ?? 0n) === 1n, "not the authentic factory")
  need(factory.datum?.drawPolicy === ctx.policy && Number(factory.datum.preset) === PRESET.id, "factory is for another draw policy or preset")
  need(settings?.datum, "Settings not readable")
  const b = bounds(settings.datum)
  if (b.paused) fail("new draws are paused")
  let cap
  try { cap = A.capacityOf(maxIssued) } catch (e) { refuse(e.message) }
  let p, c
  try { p = BigInt(price); c = BigInt(close) } catch { refuse("price and close must be whole numbers") }
  if (p < b.minPrice || p > b.maxPrice) refuse(`ticket price must be from ${b.minPrice} to ${b.maxPrice} lovelace`)
  if (c % 1000n !== 0n) refuse("close must be a whole second")
  // On a whole second, so it equals the earliest validity the script sees
  // (mesh.mjs rounds invalidBefore up to the next slot start).
  const first = ((BigInt(nowMs) + 999n) / 1000n) * 1000n
  if (c - first > b.maxSaleMs) refuse(`sales can last at most ${b.maxSaleMs / 60_000n} minutes`)
  const until = min(first + TX_TTL_MS, c - b.minSaleMs)
  if (until <= first + 1000n) refuse(`sales must last at least ${b.minSaleMs / 60_000n} minutes`)
  const drawId = A.drawIdOf(seed.ref)
  const terms = A.termsFor(drawId, creator, { price: p, opens: first, close: c, maxIssued: cap }, ctx.timing)
  const pot = { terms, status: { kind: "open" }, nodes: null, closed: 0 }
  const node = newNode(ctx, terms, 1, null)
  return plan(ctx, {
    action: "create", drawId, terms,
    spends: [{ utxo: seed, redeemer: null }],
    reads: [settings, factory],
    mint: mintOf(ctx, { [drawId]: 1n, [A.nodeName(drawId, 1)]: 1n }, A.action.create(terms, seed.ref, factory.ref)),
    outputs: [potOut(ctx, pot, PRESET.potDeposit + PRESET.seed), nodeOut(ctx, node)],
    signers: [creator.key],
    validity: ttl(first, until),
  })
}

// ---------- Orders ----------
/**
 * The buyer's own wallet transaction: no script runs, no service key. The
 * order holds exactly the draw's price plus the receipt ADA.
 */
export function placeOrder(ctx, { terms, owner, holder }) {
  need(owner.key && holder.key, "owner and holder must be key addresses")
  const order = { drawId: terms.drawId, owner, holder }
  return plan(ctx, {
    action: "order", spends: [], reads: [], mint: null,
    outputs: [{ address: { script: ctx.policy }, lovelace: A.orderLovelace(terms.price), assets: {}, datum: A.orderData(order), decoded: order }],
    signers: [], validity: ttl(null, null),
  })
}

function orderValid(ctx, o, t) {
  return o.address.script === ctx.policy && Object.keys(o.assets).length === 0 && o.lovelace === A.orderLovelace(t.price)
    && o.datum?.drawId === t.drawId && o.datum.owner?.key && o.datum.holder?.key
}

/**
 * Anyone fills; the receipt goes to the order's holder. With `rewardee` (a
 * key address) the fill also splits the node: two children funded from this
 * ticket's price, and the split reward to `rewardee`.
 */
export function fill(ctx, { node, order, nowMs, rewardee = null }) {
  need(isNode(ctx, node), "not a node")
  const n = node.datum, t = n.terms
  need(orderValid(ctx, order, t), "order cannot be filled (value, tokens or draw); its owner can cancel it")
  need(n.frozen == null && BigInt(n.sold) < BigInt(t.maxIssued), "sale closed or sold out")
  const now = BigInt(nowMs)
  need(now < BigInt(t.close), "past close")
  const name = A.receiptName(t.drawId, n.h, n.sold)
  const next = { ...n, sold: Number(n.sold) + 1, acc: A.fillAcc(n.acc, name, order.ref), held: BigInt(n.held) + BigInt(t.price) }
  const receiptOut = { address: order.datum.holder, lovelace: PRESET.receiptAda, assets: { [unit(ctx.policy, name)]: 1n }, datum: null }
  const spends = [{ utxo: node, redeemer: A.spendAction.delegate() }, { utxo: order, redeemer: A.spendAction.delegate() }]
  const validity = ttl(now, min(now + TX_TTL_MS, BigInt(t.close)))
  if (rewardee == null) {
    return plan(ctx, {
      action: "fill", receipt: name, node: n.h, spends, reads: [],
      mint: mintOf(ctx, { [name]: 1n }, A.action.fill(node.ref, order.ref)),
      outputs: [nodeOut(ctx, next), receiptOut], signers: [], validity,
    })
  }
  need(rewardee.key, "the split reward goes to a key address")
  need(n.split == null && A.canSplitAt(n.h) && A.splittable(t), "this node cannot split")
  const l = 2 * n.h
  const left = newNode(ctx, t, l, order.datum.holder), right = newNode(ctx, t, l + 1, order.datum.holder)
  return plan(ctx, {
    action: "fill", receipt: name, node: n.h, split: [l, l + 1], spends, reads: [],
    mint: mintOf(ctx, { [name]: 1n, [A.nodeName(t.drawId, l)]: 1n, [A.nodeName(t.drawId, l + 1)]: 1n }, A.action.fill(node.ref, order.ref, rewardee)),
    outputs: [
      nodeOut(ctx, { ...next, held: next.held - TREE.splitCost, split: Number(n.sold) }), receiptOut,
      nodeOut(ctx, left), nodeOut(ctx, right), pay(rewardee, TREE.splitReward),
    ],
    signers: [], validity,
  })
}

/** The order's owner takes back its entire value, whatever it holds, any time. */
export function cancel(ctx, { order }) {
  need(order.address.script === ctx.policy && order.datum?.owner?.key, "not an order")
  need(!Object.keys(order.assets).some(u => u.startsWith(ctx.policy)), "holds a draw token: not an order")
  return plan(ctx, {
    action: "cancel",
    spends: [{ utxo: order, redeemer: A.spendAction.cancel() }], reads: [], mint: null,
    outputs: [{ address: order.datum.owner, lovelace: order.lovelace, assets: order.assets, datum: null }],
    signers: [order.datum.owner.key], validity: ttl(null, null),
  })
}

// ---------- Optional contribution and freeze ----------
export function contribute(ctx, { node, nonce, nowMs }) {
  need(isNode(ctx, node), "not a node")
  const n = node.datum, t = n.terms, now = BigInt(nowMs)
  need(n.frozen == null && now >= BigInt(t.close) && now < BigInt(t.sealEnd), "contributions are open only in [close, seal end)")
  const next = { ...n, acc: A.sealAcc(n.acc, nonce), contributions: Number(n.contributions) + 1 }
  return plan(ctx, {
    action: "contribute", node: n.h,
    spends: [{ utxo: node, redeemer: A.spendAction.contribute(nonce) }], reads: [], mint: null,
    outputs: [{ ...nodeOut(ctx, next), lovelace: node.lovelace }],
    signers: [], validity: ttl(now, min(now + TX_TTL_MS, BigInt(t.sealEnd))),
  })
}

/**
 * Freezes `nodes` (one transaction, each into its own output) from seal end
 * on. A node that split reads its two frozen children from `byH` (h ->
 * UTxO); a child cannot be merged in the same transaction as its parent.
 */
export function merge(ctx, { nodes, byH = new Map(), nowMs }) {
  need(nodes.length > 0, "nothing to merge")
  const now = BigInt(nowMs)
  const spent = new Set(nodes.map(u => u.datum?.h))
  const reads = [], outputs = [], spends = []
  nodes.forEach((node, i) => {
    need(isNode(ctx, node), "not a node")
    const n = node.datum, t = n.terms
    need(n.frozen == null && now >= BigInt(t.sealEnd), "merge opens at seal end, once per node")
    let kids = null
    if (n.split != null) {
      need(!spent.has(2 * n.h) && !spent.has(2 * n.h + 1), "merge children before their parent")
      kids = [nodeOf(ctx, byH, t, 2 * n.h), nodeOf(ctx, byH, t, 2 * n.h + 1)]
      reads.push(...kids)
      kids = kids.map(k => k.datum)
    }
    spends.push({ utxo: node, redeemer: A.spendAction.merge(i) })
    outputs.push({ ...nodeOut(ctx, { ...n, frozen: A.freeze(n, kids) }), lovelace: node.lovelace })
  })
  return plan(ctx, {
    action: "merge", nodes: nodes.map(u => u.datum.h),
    spends, reads, mint: null, outputs, signers: [], validity: ttl(now, now + TX_TTL_MS),
  })
}

// ---------- Checkpointed verification ----------
/** The transcript root and ticket total from the frozen node 1. */
export function transcriptOf(ctx, root) {
  const n = root.datum
  need(n.h === 1 && n.frozen != null, "node 1 not frozen")
  const total = A.subtreeTickets(n)
  return { root: A.transcriptRoot(ctx.magic, ctx.policy, n.terms.drawId, n.frozen.digest, total), total: Number(total) }
}

/** Starts verification. `proof` = { y, ySer, proof, disc, ell } from the prover for transcriptOf(root). */
export function begin(ctx, { pot, node, anchor, proof, nowMs }) {
  need(isPot(ctx, pot) && isNode(ctx, node) && node.datum.h === 1, "pot and node 1 required")
  const t = pot.datum.terms, now = BigInt(nowMs)
  need(pot.datum.status.kind === "open", "already settled")
  const { root, total } = transcriptOf(ctx, node)
  need(total > 0, "no tickets: timeout path only")
  need(now >= BigInt(t.sealEnd) && now < BigInt(t.refundAt), "verification window is [seal end, refund)")
  need(anchor.address.key, "anchor must be a key input")
  const v = { terms: t, root, total, ...proof, phase: { kind: "encode" }, anchor: anchor.ref, starter: anchor.address }
  const name = A.verifyName(ctx.policy, t.drawId, anchor.ref)
  return plan(ctx, {
    action: "begin", verifyName: name, verify: v,
    spends: [{ utxo: anchor, redeemer: null }], reads: [pot, node],
    mint: mintOf(ctx, { [name]: 1n }, A.action.begin(v, anchor.ref)),
    outputs: [scriptOut(ctx, name, PRESET.verifyDeposit, v, A.verifyData)],
    signers: [], validity: ttl(now, min(now + TX_TTL_MS, BigInt(t.refundAt))),
  })
}

/**
 * One checkpoint: `next` is the Verify state after `step` (computed by the
 * prover-side scheduler). The verifier runs as a zero withdrawal and checks
 * the new phase; the draw script checks that only the phase changed.
 */
export function progress(ctx, { verify, pot, step, next, nowMs }) {
  const t = verify.datum.terms, now = BigInt(nowMs)
  need(pot.datum.status.kind === "open" && now >= BigInt(t.sealEnd) && now < BigInt(t.refundAt), "verification window closed")
  return plan(ctx, {
    action: "progress",
    spends: [{ utxo: verify, redeemer: A.spendAction.progress(0, step.n, step.hints) }], reads: [pot], mint: null,
    verifier: { hash: ctx.verifier, redeemer: A.C() },
    outputs: [{ address: verify.address, lovelace: verify.lovelace, assets: verify.assets, datum: A.verifyData(next), decoded: next }],
    signers: [], validity: ttl(now, min(now + TX_TTL_MS, BigInt(t.refundAt))),
  })
}

export function settle(ctx, { pot, verify, node, nowMs }) {
  const v = verify.datum, t = pot.datum.terms, now = BigInt(nowMs)
  need(pot.datum.status.kind === "open" && v.phase.kind === "done", "verification not done")
  need(now >= BigInt(t.sealEnd) && now < BigInt(t.refundAt), "settlement window closed")
  const winner = A.winnerIndex(v.root, v.ySer, v.total)
  const status = { kind: "settled", winner, total: v.total, root: v.root, y: v.ySer }
  const name = A.verifyName(ctx.policy, t.drawId, v.anchor)
  need(isNode(ctx, node) && node.datum.h === 1 && node.datum.frozen != null, "frozen node 1 required")
  return plan(ctx, {
    action: "settle", winner,
    spends: [{ utxo: pot, redeemer: A.spendAction.delegate() }, { utxo: verify, redeemer: A.spendAction.delegate() }], reads: [node],
    mint: mintOf(ctx, { [name]: -1n }, A.action.settle(pot.ref, verify.ref)),
    outputs: [potOut(ctx, { ...pot.datum, status, nodes: Number(node.datum.frozen.nodes) }, PRESET.potDeposit + PRESET.seed), pay(v.starter, PRESET.verifyDeposit)],
    signers: [], validity: ttl(now, min(now + TX_TTL_MS, BigInt(t.refundAt))),
  })
}

/** Abandoned or obsolete verification: the deposit returns to its starter. */
export function discard(ctx, { verify, pot, nowMs }) {
  const v = verify.datum, now = BigInt(nowMs)
  const finished = now >= BigInt(v.terms.refundAt) || (pot && pot.datum.status.kind !== "open")
  need(finished, "verification can still finish")
  const name = A.verifyName(ctx.policy, v.terms.drawId, v.anchor)
  return plan(ctx, {
    action: "discard",
    spends: [{ utxo: verify, redeemer: A.spendAction.delegate() }], reads: now >= BigInt(v.terms.refundAt) ? [] : [pot],
    mint: mintOf(ctx, { [name]: -1n }, A.action.discard(verify.ref)),
    outputs: [pay(v.starter, PRESET.verifyDeposit)],
    signers: [], validity: ttl(now, null),
  })
}

// ---------- After settlement ----------
/**
 * The current holder of the winning receipt signs and takes the seed; the
 * receipt's place in the ticket order is proven from its node's frozen
 * ancestors (read from `byH`). The ticket money follows by sweeps.
 */
export function claim(ctx, { pot, receipt, byH }) {
  const s = pot.datum.status, t = pot.datum.terms
  need(s.kind === "settled", "claim follows settlement once")
  const frozen = new Map([...byH].map(([h, u]) => [h, u.datum]))
  const { h, i } = A.locate(s.winner, frozen)
  const name = A.receiptName(t.drawId, h, i)
  need(holds(ctx, receipt, name) && receipt.address.key, "not the winning receipt at a key address")
  const path = []
  for (let c = h; c >= 1; c = c >> 1) path.unshift(nodeOf(ctx, byH, t, c))
  return plan(ctx, {
    action: "claim", winner: { h, i, name },
    spends: [{ utxo: pot, redeemer: A.spendAction.delegate() }, { utxo: receipt, redeemer: null }], reads: path,
    mint: mintOf(ctx, { [name]: -1n }, A.action.claim(pot.ref, receipt.ref, name)),
    outputs: [potOut(ctx, { ...pot.datum, status: { kind: "claimed", holder: receipt.address, total: s.total } }, PRESET.potDeposit), pay(receipt.address, PRESET.seed)],
    signers: [receipt.address.key], validity: ttl(null, null),
  })
}

/** Payouts in output order, none for a zero amount (draw.ak pays). */
const pays = list => list.filter(([, amount]) => amount > 0n).map(([to, amount]) => pay(to, amount))

/**
 * After the claim, anyone sweeps nodes: their ticket money and every child's
 * deposit go to the winner, node 1's deposit back to the creator.
 */
export function sweep(ctx, { pot, nodes }) {
  const s = pot.datum.status, t = pot.datum.terms
  need(s.kind === "claimed", "sweeps follow the claim")
  need(nodes.length > 0, "nothing to sweep")
  for (const u of nodes) need(isNode(ctx, u) && sameTerms(u.datum.terms, t) && Number(u.datum.refunded) === 0, "not a node of this settled draw")
  const toWinner = nodes.reduce((a, u) => a + BigInt(u.datum.held) + (u.datum.funder ? PRESET.nodeDeposit : 0n), 0n)
  const toCreator = nodes.some(u => !u.datum.funder) ? PRESET.nodeDeposit : 0n
  return plan(ctx, {
    action: "sweep", nodes: nodes.map(u => u.datum.h),
    spends: [{ utxo: pot, redeemer: A.spendAction.delegate() }, ...nodes.map(u => ({ utxo: u, redeemer: A.spendAction.delegate() }))], reads: [],
    mint: mintOf(ctx, Object.fromEntries(nodes.map(u => [A.nodeName(t.drawId, u.datum.h), -1n])), A.action.sweep(pot.ref, nodes.map(u => u.ref))),
    outputs: [potOut(ctx, { ...pot.datum, closed: Number(pot.datum.closed) + nodes.length }, PRESET.potDeposit), ...pays([[s.holder, toWinner], [t.creator, toCreator]])],
    signers: [], validity: ttl(null, null),
  })
}

export function burnLosing(ctx, { pot, receipt, name }) {
  need(pot.datum.status.kind === "claimed", "burn losing receipts after the claim")
  need(A.receiptIndex(pot.datum.terms.drawId, name) != null && holds(ctx, receipt, name) && receipt.address.key, "not a receipt of this draw at a key address")
  return plan(ctx, {
    action: "burnLosing",
    spends: [{ utxo: receipt, redeemer: null }], reads: [pot],
    mint: mintOf(ctx, { [name]: -1n }, A.action.burnLosing(receipt.ref, name)),
    outputs: [], signers: [receipt.address.key], validity: ttl(null, null),
  })
}

// ---------- Timeout recovery (no service, no proof) ----------
/** What a receipt of node `n` refunds: its price, less the split cost for the ticket that paid the node's split. */
export const refundOf = (n, i) => BigInt(n.terms.price) - (n.split != null && Number(n.split) === Number(i) ? TREE.splitCost : 0n)

export function refund(ctx, { node, pot, receipt, name, nowMs }) {
  const n = node.datum, t = n.terms, now = BigInt(nowMs)
  need(pot.datum.status.kind === "open" && now >= BigInt(t.refundAt), "refunds open at R while unsettled")
  const index = A.receiptIndex(t.drawId, name)
  need(index != null && index.h === n.h && index.i < Number(n.sold) && holds(ctx, receipt, name) && receipt.address.key, "not an issued receipt of this node at a key address")
  const amount = refundOf(n, index.i)
  return plan(ctx, {
    action: "refund", node: n.h, amount,
    spends: [{ utxo: node, redeemer: A.spendAction.delegate() }, { utxo: receipt, redeemer: null }], reads: [pot],
    mint: mintOf(ctx, { [name]: -1n }, A.action.refund(node.ref, receipt.ref, name)),
    outputs: [nodeOut(ctx, { ...n, refunded: Number(n.refunded) + 1, held: BigInt(n.held) - amount }), ...pays([[receipt.address, amount]])],
    signers: [receipt.address.key], validity: ttl(now, null),
  })
}

/** Anyone records the tree's node count in an unsettled pot, from the frozen node 1. */
export function count(ctx, { pot, node }) {
  need(isPot(ctx, pot) && pot.datum.nodes == null, "the count is already recorded")
  need(isNode(ctx, node) && node.datum.h === 1 && node.datum.frozen != null && sameTerms(node.datum.terms, pot.datum.terms), "frozen node 1 required")
  return plan(ctx, {
    action: "count",
    spends: [{ utxo: pot, redeemer: A.spendAction.count() }], reads: [node], mint: null,
    outputs: [{ ...potOut(ctx, { ...pot.datum, nodes: Number(node.datum.frozen.nodes) }, pot.lovelace) }],
    signers: [], validity: ttl(null, null),
  })
}

/**
 * From R, once the count is recorded, anyone closes frozen, fully refunded
 * nodes; each deposit returns to whoever paid it.
 */
export function close(ctx, { pot, nodes, nowMs }) {
  const t = pot.datum.terms, now = BigInt(nowMs)
  need(pot.datum.status.kind === "open" && pot.datum.nodes != null && now >= BigInt(t.refundAt), "close opens at R, after the count")
  need(nodes.length > 0, "nothing to close")
  for (const u of nodes) {
    need(isNode(ctx, u) && sameTerms(u.datum.terms, t), "not a node of this draw")
    need(u.datum.frozen != null && Number(u.datum.refunded) === Number(u.datum.sold) && BigInt(u.datum.held) === 0n, "node " + u.datum.h + " has receipts outstanding or is not frozen")
  }
  return plan(ctx, {
    action: "close", nodes: nodes.map(u => u.datum.h),
    spends: [{ utxo: pot, redeemer: A.spendAction.delegate() }, ...nodes.map(u => ({ utxo: u, redeemer: A.spendAction.delegate() }))], reads: [],
    mint: mintOf(ctx, Object.fromEntries(nodes.map(u => [A.nodeName(t.drawId, u.datum.h), -1n])), A.action.close(pot.ref, nodes.map(u => u.ref))),
    outputs: [potOut(ctx, { ...pot.datum, closed: Number(pot.datum.closed) + nodes.length }, PRESET.potDeposit + PRESET.seed),
      ...nodes.map(u => pay(u.datum.funder ?? t.creator, PRESET.nodeDeposit))],
    signers: [], validity: ttl(now, null),
  })
}

export function reclaim(ctx, { pot }) {
  const d = pot.datum, t = d.terms
  need(d.status.kind !== "settled" && d.nodes != null && Number(d.nodes) === Number(d.closed), "reclaim once every node is closed, or after the claim and sweeps")
  const amount = d.status.kind === "open" ? PRESET.potDeposit + PRESET.seed : PRESET.potDeposit
  return plan(ctx, {
    action: "reclaim",
    spends: [{ utxo: pot, redeemer: A.spendAction.delegate() }], reads: [],
    mint: mintOf(ctx, { [t.drawId]: -1n }, A.action.reclaim(pot.ref)),
    outputs: [pay(t.creator, amount)],
    signers: [t.creator.key], validity: ttl(null, null),
  })
}

// ---------- Choosing nodes (drawState views: { nodes, byH }) ----------
/** Batch sizes the worker starts from; a batch that does not fit is halved. */
export const BATCH = Object.freeze({ merge: 4, sweep: 4, close: 4 })

/**
 * The node a fill should go to: an open node of the draw, preferring nodes
 * that have not split (the tree's leaves), then the fewest tickets, then the
 * lowest index, so fills spread across the tree.
 */
export function fillTarget(s) {
  const open = s.nodes.filter(u => u.datum.frozen == null && BigInt(u.datum.sold) < BigInt(u.datum.terms.maxIssued))
  open.sort((a, b) => (a.datum.split != null) - (b.datum.split != null) || a.datum.sold - b.datum.sold || a.datum.h - b.datum.h)
  return open[0] ?? null
}

/**
 * Whether a fill of `node` should also split it: the draw allows splits, the
 * node can, and more orders wait than the draw has open leaves to take them.
 */
export function shouldSplit(s, node, waiting) {
  const d = node.datum
  if (d.split != null || !A.canSplitAt(d.h) || !A.splittable(d.terms)) return false
  const leaves = s.nodes.filter(u => u.datum.frozen == null && u.datum.split == null).length
  return waiting > leaves
}

/** Unfrozen nodes whose children (if any) are frozen, deepest first. */
export function mergeable(s) {
  const frozen = h => s.byH.get(h)?.datum.frozen != null
  return s.nodes
    .filter(u => u.datum.frozen == null && (u.datum.split == null || (frozen(2 * u.datum.h) && frozen(2 * u.datum.h + 1))))
    .sort((a, b) => b.datum.h - a.datum.h)
}

/** Frozen, fully refunded nodes (the refund path's Close). */
export const closable = s => s.nodes.filter(u => u.datum.frozen != null && u.datum.refunded === u.datum.sold && BigInt(u.datum.held) === 0n)

/** The frozen tree as h -> UTxO, or null while any live node is unfrozen. */
export const frozenTree = s => s.nodes.every(u => u.datum.frozen != null) ? s.byH : null

/**
 * The frozen record every node will have once merged: computable from seal
 * end, when nothing can change the tree any more. h -> Frozen.
 */
export function plannedFreeze(s) {
  const out = new Map()
  const visit = h => {
    const n = s.byH.get(h)?.datum
    if (!n) throw Error("node " + h + " missing from the tree")
    if (n.frozen) { out.set(h, n.frozen); return n.frozen }
    const kids = n.split == null ? null : [2 * h, 2 * h + 1].map(c => ({ ...s.byH.get(c)?.datum, frozen: visit(c) }))
    const f = A.freeze(n, kids)
    out.set(h, f)
    return f
  }
  visit(1)
  return out
}

/** The transcript root and total once every node is frozen (proving can start at seal end). */
export function plannedRoot(ctx, s) {
  const f = plannedFreeze(s).get(1)
  const root = s.byH.get(1).datum
  const total = BigInt(root.sold) + BigInt(f.left) + BigInt(f.right)
  return { root: A.transcriptRoot(ctx.magic, ctx.policy, root.terms.drawId, f.digest, total), total: Number(total) }
}
