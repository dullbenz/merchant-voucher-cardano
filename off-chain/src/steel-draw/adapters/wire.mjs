// Browser contract in spec/steel-draw-api-v1.md. Convert the ABI only at the wire boundary.
import { createHash } from "node:crypto"
import { PRESET as p, FACTORY_TOKEN_HEX, receiptIndex } from "../chain/abi.mjs"
import { toBech32, drawState } from "../chain/decode.mjs"
import { addressHex, addressBech32, refStr } from "./common.mjs"

export const preset = {
  id: String(p.id),
  price: String(p.price),
  receiptAda: String(p.receiptAda),
  seed: String(p.seed),
  potReserve: String(p.potDeposit),
  rootReserve: String(p.nodeDeposit),
  capacity: Number(p.maxIssued),
  saleSeconds: Number(p.saleMs / 1000n),
  sealSeconds: Number(p.sealMs / 1000n),
  refundSeconds: Number(p.timeoutMs / 1000n),
  iterations: Number(p.iterations),
}
export const publicManifest = (m) => ({
  id: m.id,
  policy: m.drawPolicy,
  scriptHex: "70" + m.drawPolicy,
  factoryHex: "70" + m.factoryHash,
  factoryUnit: m.factoryHash + FACTORY_TOKEN_HEX,
  scriptRefs: [typeof m.drawReferenceRef === "string" ? m.drawReferenceRef : refStr(m.drawReferenceRef)],
  preset,
})
const sort = (x) =>
  Array.isArray(x)
    ? x.map(sort)
    : x && typeof x === "object"
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, sort(x[k])]),
        )
      : x
export const pin = (m) =>
  createHash("sha256")
    .update(JSON.stringify(sort(publicManifest(m))))
    .digest("hex")
const hex = (a) => addressHex(toBech32(a))
const orderView = (o, fill, owner = false) => ({
  ref: refStr(o.ref),
  drawId: o.datum.drawId,
  holderHex: hex(o.datum.holder),
  actions: [...(fill ? ["fill"] : []), ...(owner ? ["cancel"] : [])],
})
const iso = (ms) => new Date(Number(ms)).toISOString()
export function view(s, phase, facts, manifest, tip, past = {}) {
  const pot = s.pot.datum,
    t = pot.terms,
    node = s.node?.datum
  const issued = Number(node?.sold ?? pot.status.total ?? past.issued ?? 0)
  const winner = pot.status.kind === "settled" ? Number(pot.status.winner) : past.winner
  const actions = phase === "sale" && !facts.soldOut ? ["order"] : phase === "seal" ? ["contribute"] : []
  const contributions = past.contributions ?? []
  const verification = s.verifies[0]?.datum.phase.kind
  const stage =
    {
      disc: "Checking the discriminant",
      ell: "Checking the challenge",
      exp: "Verifying the proof",
      done: "Proof checked",
    }[verification] ?? (facts.merged ? "Transcript frozen" : "Waiting for the transcript")
  return {
    id: t.drawId,
    deploymentId: manifest.id,
    stateRef: refStr(s.pot.ref),
    ...(s.node && { nodeRef: refStr(s.node.ref) }),
    terms: preset,
    phase,
    issued,
    prizeLovelace: String(p.seed + BigInt(issued) * p.price),
    closeSlot: facts.closeSlot,
    sealEnd: facts.sealEnd,
    refundAt: facts.refundAt,
    closeTime: iso(t.close),
    sealEndTime: iso(t.sealEnd),
    refundTime: iso(t.refundAt),
    contributions,
    historyAvailable: past.complete === true,
    verification: {
      stage,
      checkpoints: past.checkpoints ?? 0,
      ...(past.lastHash && { lastHash: past.lastHash }),
    },
    ...(winner != null && { winner }),
    tip,
    admissibleActions: actions.filter((a) => manifest.capabilities?.includes(a)),
    orders: s.orders
      .filter((o) => o.lovelace === p.price + p.receiptAda && !Object.keys(o.assets).length)
      .map((o) => orderView(o, actions.includes("order"))),
  }
}
export async function ownedPositions({ all, provider, addressesHex, policy, phaseOf, now }) {
  const mine = new Set(addressesHex)
  const holds = (a) => mine.has(hex(a))
  const state = (id) => drawState(all, id)
  const phase = (s) => (s.pot ? phaseOf(s, now) : "closed")
  const receipts = []
  for (const address of new Set(addressesHex)) {
    for (const u of await provider.fetchAddressUTxOs(addressBech32(address)))
      for (const { unit, quantity } of u.output.amount) {
        if (!unit.startsWith(policy) || unit.length !== 120 || quantity !== "1") continue
        const drawId = unit.slice(56, 104),
          i = receiptIndex(drawId, unit.slice(56))
        if (i === null || i >= Number(p.maxIssued)) continue
        const s = state(drawId),
          ph = phase(s),
          status = s.pot?.datum.status
        const winner =
          status?.kind === "settled" ? status.winner : (await provider.drawHistory?.(drawId))?.winner
        const actions =
          ph === "refund"
            ? ["refund"]
            : ph === "claimable" && winner === i
              ? ["claim"]
              : ph === "claimed" && winner != null && winner !== i
                ? ["burnLosing"]
                : []
        receipts.push({ ref: refStr(u.input), unit, drawId, index: i, actions })
      }
  }
  const orders = all
    .filter((o) => o.kind === "order" && (holds(o.datum.owner) || holds(o.datum.holder)))
    .map((o) => {
      const s = state(o.datum.drawId)
      return orderView(
        o,
        phase(s) === "sale" && s.node?.datum.sold < Number(p.maxIssued),
        holds(o.datum.owner),
      )
    })
  const creatorDraws = all
    .filter((o) => o.kind === "pot" && holds(o.datum.terms.creator))
    .map((o) => {
      const drawId = o.datum.terms.drawId,
        s = state(drawId),
        ph = phase(s)
      const node = s.node?.datum
      return {
        drawId,
        actions:
          ph === "claimed" || ph === "closed"
            ? ["reclaim"]
            : ph === "refund" && node && node.refunded === node.sold
              ? ["close"]
              : [],
      }
    })
  return { orders, receipts, creatorDraws, past: [], nextCursor: null }
}
