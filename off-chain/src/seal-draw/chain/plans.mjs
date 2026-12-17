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
const nodeLovelace = n => PRESET.nodeDeposit + (BigInt(n.sold) - BigInt(n.refunded)) * BigInt(n.terms.price)
const potOut = (ctx, pot, lovelace) => scriptOut(ctx, pot.terms.drawId, lovelace, pot, x => A.potData(x.terms, x.status, x.nodeLive))
const nodeOut = (ctx, node) => scriptOut(ctx, A.nodeName(node.terms.drawId), nodeLovelace(node), node, x => A.nodeData(x.terms, x))

function holds(ctx, u, name) { return (u.assets[unit(ctx.policy, name)] ?? 0n) === 1n }
function isPot(ctx, u) { return u.address.script === ctx.policy && u.datum?.status && holds(ctx, u, u.datum.terms.drawId) }
function isNode(ctx, u) { return u.address.script === ctx.policy && "sold" in (u.datum ?? {}) && holds(ctx, u, A.nodeName(u.datum.terms.drawId)) }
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
  const pot = { terms, status: { kind: "open" }, nodeLive: true }
  const node = { terms, sold: 0, refunded: 0, acc: A.acc0(ctx.magic, ctx.policy, drawId), contributions: 0, frozen: null }
  return plan(ctx, {
    action: "create", drawId, terms,
    spends: [{ utxo: seed, redeemer: null }],
    reads: [settings, factory],
    mint: mintOf(ctx, { [drawId]: 1n, [A.nodeName(drawId)]: 1n }, A.action.create(terms, seed.ref, factory.ref)),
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

/** Anyone fills; the receipt goes to the order's holder. */
export function fill(ctx, { node, order, nowMs }) {
  need(isNode(ctx, node), "not a node")
  const n = node.datum, t = n.terms
  need(orderValid(ctx, order, t), "order cannot be filled (value, tokens or draw); its owner can cancel it")
  need(n.frozen == null && BigInt(n.sold) < BigInt(t.maxIssued), "sale closed or sold out")
  const now = BigInt(nowMs)
  need(now < BigInt(t.close), "past close")
  const name = A.receiptName(t.drawId, n.sold)
  const next = { ...n, sold: Number(n.sold) + 1, acc: A.fillAcc(n.acc, name, order.ref) }
  return plan(ctx, {
    action: "fill", receipt: name,
    spends: [{ utxo: node, redeemer: A.spendAction.delegate() }, { utxo: order, redeemer: A.spendAction.delegate() }],
    reads: [], mint: mintOf(ctx, { [name]: 1n }, A.action.fill(node.ref, order.ref)),
    outputs: [nodeOut(ctx, next), { address: order.datum.holder, lovelace: PRESET.receiptAda, assets: { [unit(ctx.policy, name)]: 1n }, datum: null }],
    signers: [], validity: ttl(now, min(now + TX_TTL_MS, BigInt(t.close))),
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
    action: "contribute",
    spends: [{ utxo: node, redeemer: A.spendAction.contribute(nonce) }], reads: [], mint: null,
    outputs: [{ ...nodeOut(ctx, next), lovelace: node.lovelace }],
    signers: [], validity: ttl(now, min(now + TX_TTL_MS, BigInt(t.sealEnd))),
  })
}

export function merge(ctx, { node, nowMs }) {
  need(isNode(ctx, node), "not a node")
  const n = node.datum, now = BigInt(nowMs)
  need(n.frozen == null && now >= BigInt(n.terms.sealEnd), "merge opens at seal end")
  const next = { ...n, frozen: A.nodeDigest(n.acc, n.sold, n.contributions) }
  return plan(ctx, {
    action: "merge",
    spends: [{ utxo: node, redeemer: A.spendAction.merge() }], reads: [], mint: null,
    outputs: [{ ...nodeOut(ctx, next), lovelace: node.lovelace }],
    signers: [], validity: ttl(now, now + TX_TTL_MS),
  })
}

// ---------- Checkpointed verification ----------
export function transcriptOf(ctx, node) {
  const n = node.datum
  need(n.frozen != null, "node not frozen")
  return A.transcriptRoot(ctx.magic, ctx.policy, n.terms.drawId, n.frozen, n.sold)
}

/** Starts verification. `proof` = { y, ySer, proof, disc, ell } from the prover for transcriptOf(node). */
export function begin(ctx, { pot, node, anchor, proof, nowMs }) {
  need(isPot(ctx, pot) && isNode(ctx, node), "pot and node required")
  const t = pot.datum.terms, now = BigInt(nowMs)
  need(pot.datum.status.kind === "open", "already settled")
  need(Number(node.datum.sold) > 0, "no tickets: timeout path only")
  need(now >= BigInt(t.sealEnd) && now < BigInt(t.refundAt), "verification window is [seal end, refund)")
  need(anchor.address.key, "anchor must be a key input")
  const v = { terms: t, root: transcriptOf(ctx, node), total: node.datum.sold, ...proof, phase: { kind: "encode" }, anchor: anchor.ref, starter: anchor.address }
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
  return plan(ctx, {
    action: "settle", winner,
    spends: [{ utxo: pot, redeemer: A.spendAction.delegate() }, { utxo: verify, redeemer: A.spendAction.delegate() }], reads: [node],
    mint: mintOf(ctx, { [name]: -1n }, A.action.settle(pot.ref, verify.ref)),
    outputs: [potOut(ctx, { ...pot.datum, status }, PRESET.potDeposit + PRESET.seed), pay(v.starter, PRESET.verifyDeposit)],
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
export function sweep(ctx, { pot, node }) {
  const s = pot.datum.status, t = pot.datum.terms
  need(s.kind === "settled" && pot.datum.nodeLive, "sweep follows settlement once")
  need(Number(node.datum.refunded) === 0 && Number(node.datum.sold) === Number(s.total), "node does not match the settlement")
  return plan(ctx, {
    action: "sweep",
    spends: [{ utxo: pot, redeemer: A.spendAction.delegate() }, { utxo: node, redeemer: A.spendAction.delegate() }], reads: [],
    mint: mintOf(ctx, { [A.nodeName(t.drawId)]: -1n }, A.action.sweep(pot.ref, node.ref)),
    outputs: [potOut(ctx, { ...pot.datum, nodeLive: false }, PRESET.potDeposit + A.prizeAt(t.price, s.total)), pay(t.creator, PRESET.nodeDeposit)],
    signers: [], validity: ttl(null, null),
  })
}

/** The current holder of the winning receipt signs; the prize goes to the receipt's address. */
export function claim(ctx, { pot, receipt }) {
  const s = pot.datum.status, t = pot.datum.terms
  need(s.kind === "settled" && !pot.datum.nodeLive, "claim opens after sweep")
  const name = A.receiptName(t.drawId, s.winner)
  need(holds(ctx, receipt, name) && receipt.address.key, "not the winning receipt at a key address")
  return plan(ctx, {
    action: "claim",
    spends: [{ utxo: pot, redeemer: A.spendAction.delegate() }, { utxo: receipt, redeemer: null }], reads: [],
    mint: mintOf(ctx, { [name]: -1n }, A.action.claim(pot.ref, receipt.ref, name)),
    outputs: [potOut(ctx, { ...pot.datum, status: { kind: "claimed", holder: receipt.address, total: s.total } }, PRESET.potDeposit), pay(receipt.address, A.prizeAt(t.price, s.total))],
    signers: [receipt.address.key], validity: ttl(null, null),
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
export function refund(ctx, { node, pot, receipt, name, nowMs }) {
  const n = node.datum, t = n.terms, now = BigInt(nowMs)
  need(pot.datum.status.kind === "open" && now >= BigInt(t.refundAt), "refunds open at R while unsettled")
  const index = A.receiptIndex(t.drawId, name)
  need(index != null && index < Number(n.sold) && holds(ctx, receipt, name) && receipt.address.key, "not an issued receipt at a key address")
  return plan(ctx, {
    action: "refund",
    spends: [{ utxo: node, redeemer: A.spendAction.delegate() }, { utxo: receipt, redeemer: null }], reads: [pot],
    mint: mintOf(ctx, { [name]: -1n }, A.action.refund(node.ref, receipt.ref, name)),
    outputs: [nodeOut(ctx, { ...n, refunded: Number(n.refunded) + 1 }), pay(receipt.address, t.price)],
    signers: [receipt.address.key], validity: ttl(now, null),
  })
}

export function close(ctx, { pot, node, nowMs }) {
  const t = pot.datum.terms, now = BigInt(nowMs)
  need(pot.datum.status.kind === "open" && pot.datum.nodeLive && now >= BigInt(t.refundAt), "close opens at R")
  need(Number(node.datum.refunded) === Number(node.datum.sold), "receipts outstanding")
  return plan(ctx, {
    action: "close",
    spends: [{ utxo: pot, redeemer: A.spendAction.delegate() }, { utxo: node, redeemer: A.spendAction.delegate() }], reads: [],
    mint: mintOf(ctx, { [A.nodeName(t.drawId)]: -1n }, A.action.close(pot.ref, node.ref)),
    outputs: [potOut(ctx, { ...pot.datum, nodeLive: false }, PRESET.potDeposit + PRESET.seed), pay(t.creator, PRESET.nodeDeposit)],
    signers: [], validity: ttl(now, null),
  })
}

export function reclaim(ctx, { pot }) {
  const d = pot.datum, t = d.terms
  need(!d.nodeLive && d.status.kind !== "settled", "reclaim after close, or after the claim")
  const amount = d.status.kind === "open" ? PRESET.potDeposit + PRESET.seed : PRESET.potDeposit
  return plan(ctx, {
    action: "reclaim",
    spends: [{ utxo: pot, redeemer: A.spendAction.delegate() }], reads: [],
    mint: mintOf(ctx, { [t.drawId]: -1n }, A.action.reclaim(pot.ref)),
    outputs: [pay(t.creator, amount)],
    signers: [t.creator.key], validity: ttl(null, null),
  })
}
