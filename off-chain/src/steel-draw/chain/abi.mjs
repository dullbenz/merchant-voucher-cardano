// Steel Draw pilot ABI (TEST-ADA, Preprod only; spec/steel-draw-pilot.md).
// Mirrors on-chain/lib/steel_draw/{encoding,draw,factory}.ak: constructor
// order, field order and every STEELDRAW/v1 hash. Plutus data uses Mesh's
// {alternative, fields} form; byte strings are lowercase hex.
import { blake2b } from "@meshsdk/core-cst"

export const NETWORK = Object.freeze({ name: "preprod", magic: 1 })

export const PRESET = Object.freeze({
  id: 1, price: 5_000_000n, receiptAda: 3_000_000n, seed: 3_000_000n, potDeposit: 8_000_000n,
  nodeDeposit: 3_000_000n, verifyDeposit: 12_000_000n, iterations: 1024n, maxIssued: 8n,
  saleMs: 900_000n, sealMs: 180_000n, timeoutMs: 7_200_000n,
  capacity: 8n, admissionsMs: 604_800_000n,
})

/** Order output value and creator lock, both before fees. */
export const ORDER_LOVELACE = PRESET.price + PRESET.receiptAda
export const CREATOR_LOCK = PRESET.potDeposit + PRESET.seed + PRESET.nodeDeposit
export const prizeAt = sold => PRESET.seed + BigInt(sold) * PRESET.price

export const FACTORY_TOKEN_HEX = Buffer.from("STEELDRAW/v1/factory").toString("hex")

const hex = s => { if (!/^([0-9a-f]{2})*$/.test(s)) throw Error("not lowercase hex: " + s); return s }
export const ascii = s => Buffer.from(s, "ascii").toString("hex")
export const be = (n, width) => {
  const v = BigInt(n)
  if (v < 0n || v >= 1n << BigInt(8 * width)) throw Error("be: " + n + " does not fit " + width + " bytes")
  return v.toString(16).padStart(2 * width, "0")
}
const H = (bytes, len = 32) => blake2b.hash(bytes, len)
const tag = s => ascii("STEELDRAW/v1/" + s)

// ---------- STEELDRAW/v1 hashes (encoding.ak) ----------
export const drawIdOf = ref => H(tag("draw") + hex(ref.txHash) + be(ref.outputIndex, 4)).slice(0, 48)
export const nodeName = drawId => hex(drawId) + be(1, 2)
export const receiptName = (drawId, start) => hex(drawId) + be(1, 2) + be(start, 3) + be(1, 3)
export function receiptIndex(drawId, name) {
  if (name.length !== 64 || !name.startsWith(nodeName(drawId)) || !name.endsWith(be(1, 3))) return null
  return Number.parseInt(name.slice(52, 58), 16)
}
export const verifyName = (policy, drawId, anchor) => H(tag("verify") + hex(policy) + hex(drawId) + hex(anchor.txHash) + be(anchor.outputIndex, 4), 28)
export const acc0 = (magic, policy, drawId) => H(tag("node0") + be(magic, 4) + hex(policy) + hex(drawId))
export const fillAcc = (acc, receipt, order) => H(tag("fill") + hex(acc) + hex(receipt) + hex(order.txHash) + be(order.outputIndex, 4))
export function sealAcc(acc, nonce) {
  if (!/^[0-9a-f]{64}$/.test(nonce)) throw Error("nonce must be 32 bytes")
  return H(tag("seal") + hex(acc) + nonce)
}
export const nodeDigest = (acc, sold, contributions) => H(tag("node") + hex(acc) + be(sold, 4) + be(contributions, 4))
export const transcriptRoot = (magic, policy, drawId, digest, total) => H(tag("transcript") + be(magic, 4) + hex(policy) + hex(drawId) + hex(digest) + be(total, 4))
export function serForm([a, b]) {
  const A = BigInt(a), B = BigInt(b)
  return be(A, 65) + (B < 0n ? "01" : "00") + be(B < 0n ? -B : B, 65)
}
export const winnerIndex = (root, y, total) => Number(BigInt("0x" + H(tag("winner") + hex(root) + serForm(y))) % BigInt(total))

// ---------- Plutus data (draw.ak types) ----------
export const constr = (alternative, ...fields) => ({ alternative, fields })
export const C = (...fields) => constr(0, ...fields)
export const none = constr(1)
export const some = x => constr(0, x)
export const bool = x => constr(x ? 1 : 0)
export const outRef = r => C(hex(r.txHash), BigInt(r.outputIndex))
export const form = ([a, b]) => C(BigInt(a), BigInt(b))

/** Address {payment VerificationKey, stake None | Some(Inline(VerificationKey))}. */
export function address({ key, stake }) {
  if (!/^[0-9a-f]{56}$/.test(key)) throw Error("payment key hash required")
  if (stake != null && !/^[0-9a-f]{56}$/.test(stake)) throw Error("bad stake key hash")
  return C(C(key), stake == null ? none : some(C(C(stake))))
}

export function presetTerms(drawId, creator, closeMs) {
  const close = BigInt(closeMs)
  return {
    drawId, creator, preset: PRESET.id, price: PRESET.price, receiptAda: PRESET.receiptAda, seed: PRESET.seed,
    potDeposit: PRESET.potDeposit, nodeDeposit: PRESET.nodeDeposit, iterations: PRESET.iterations,
    maxIssued: PRESET.maxIssued, close, sealEnd: close + PRESET.sealMs, refundAt: close + PRESET.timeoutMs,
  }
}
export const termsData = t => C(hex(t.drawId), address(t.creator), BigInt(t.preset), t.price, t.receiptAda, t.seed,
  t.potDeposit, t.nodeDeposit, t.iterations, t.maxIssued, BigInt(t.close), BigInt(t.sealEnd), BigInt(t.refundAt))

export const factoryState = s => C(hex(s.drawPolicy), BigInt(s.preset), BigInt(s.remaining), BigInt(s.admissionsEnd))

/** Status: Open | Settled{winner,total,root,y} | Claimed{holder,total}. */
export const status = s => s.kind === "open" ? constr(0)
  : s.kind === "settled" ? constr(1, BigInt(s.winner), BigInt(s.total), hex(s.root), hex(s.y))
  : s.kind === "claimed" ? constr(2, address(s.holder), BigInt(s.total))
  : (() => { throw Error("unknown status " + s.kind) })()
export const potData = (t, st, nodeLive) => C(termsData(t), status(st), bool(nodeLive))
export const nodeData = (t, n) => C(termsData(t), BigInt(n.sold), BigInt(n.refunded), hex(n.acc), BigInt(n.contributions), n.frozen == null ? none : some(hex(n.frozen)))
export const orderData = o => C(hex(o.drawId), address(o.owner), address(o.holder))

export const phase = ph => ph.kind === "disc" ? constr(0, BigInt(ph.counter), BigInt(ph.rounds))
  : ph.kind === "ell" ? constr(1, BigInt(ph.counter), BigInt(ph.rounds))
  : ph.kind === "exp" ? constr(2, form(ph.acc), BigInt(ph.bit), BigInt(ph.l), BigInt(ph.r), ph.table == null ? none : some([form(ph.table[0]), form(ph.table[1])]))
  : ph.kind === "done" ? constr(3)
  : (() => { throw Error("unknown phase " + ph.kind) })()
export const verifyData = v => C(termsData(v.terms), hex(v.root), BigInt(v.total), form(v.y), form(v.proof), BigInt(v.disc), BigInt(v.ell), phase(v.phase), outRef(v.anchor), address(v.starter))

// Mint redeemer Action (constructor order of draw.ak).
export const action = {
  create: (t, seedRef, factoryRef) => constr(0, termsData(t), outRef(seedRef), outRef(factoryRef)),
  fill: (nodeRef, orderRef) => constr(1, outRef(nodeRef), outRef(orderRef)),
  begin: (v, anchor) => constr(2, verifyData(v), outRef(anchor)),
  settle: (potRef, verifyRef) => constr(3, outRef(potRef), outRef(verifyRef)),
  discard: verifyRef => constr(4, outRef(verifyRef)),
  sweep: (potRef, nodeRef) => constr(5, outRef(potRef), outRef(nodeRef)),
  claim: (potRef, receiptRef, name) => constr(6, outRef(potRef), outRef(receiptRef), hex(name)),
  refund: (nodeRef, receiptRef, name) => constr(7, outRef(nodeRef), outRef(receiptRef), hex(name)),
  close: (potRef, nodeRef) => constr(8, outRef(potRef), outRef(nodeRef)),
  reclaim: potRef => constr(9, outRef(potRef)),
  burnLosing: (receiptRef, name) => constr(10, outRef(receiptRef), hex(name)),
}
// Spend redeemer SpendAction.
export const spendAction = {
  delegate: () => constr(0),
  contribute: nonce => { if (!/^[0-9a-f]{64}$/.test(nonce)) throw Error("nonce must be 32 bytes"); return constr(1, nonce) },
  merge: () => constr(2),
  progress: (outputIndex, n, hints) => constr(3, C(BigInt(outputIndex), BigInt(n), hints)),
  cancel: () => constr(4),
}

/** Draw validator parameter Config {factory, settings_policy, settings_name, magic}. */
export const configData = c => C(hex(c.factory), hex(c.settingsPolicy), hex(c.settingsName), BigInt(c.magic))
