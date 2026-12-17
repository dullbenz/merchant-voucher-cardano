// Browser contract in spec/seal-draw-api-v1.md. Convert the ABI only at the wire boundary.
import { createHash } from "node:crypto"
import { PRESET as p, BOUNDS, FACTORY_TOKEN_HEX, networkOf, orderLovelace, prizeAt, receiptIndex, timingOf } from "../chain/abi.mjs"
import { toBech32, drawState } from "../chain/decode.mjs"
import { addressHex, addressBech32, refStr } from "./common.mjs"

/**
 * The release's wire preset: what every draw of the release shares (amounts,
 * seal window W, settlement window, attacker speed) and the hard bounds of what a creator chooses
 * (price, sale length, ticket cap). Settings may narrow the bounds; the
 * context endpoint reports the current Settings.
 */
export function presetOf(m) {
  const t = timingOf(m.timing)
  return {
    id: String(p.id),
    receiptAda: String(p.receiptAda),
    seed: String(p.seed),
    potReserve: String(p.potDeposit),
    rootReserve: String(p.nodeDeposit),
    verifyReserve: String(p.verifyDeposit),
    sealSeconds: Number(t.sealMs / 1000n),
    refundSeconds: Number(t.settleMs / 1000n),
    rate: Number(t.rate),
    minPrice: String(BOUNDS.minPrice),
    maxPrice: String(BOUNDS.maxPrice),
    minSaleSeconds: Number(BOUNDS.minSaleMs / 1000n),
    maxSaleSeconds: Number(BOUNDS.maxSaleMs / 1000n),
    capacity: Number(BOUNDS.maxTickets),
  }
}

const ref = r => (typeof r === "string" ? r : refStr(r))
/** Enterprise script address header: 0x70 on testnets, 0x71 on mainnet. */
const scriptHeader = net => (net.id === 1 ? "71" : "70")

export const publicManifest = (m) => {
  const net = networkOf(m.network)
  return {
    id: m.id,
    network: net.name,
    policy: m.drawPolicy,
    scriptHex: scriptHeader(net) + m.drawPolicy,
    factoryHex: scriptHeader(net) + m.factoryHash,
    factoryUnit: m.factoryHash + FACTORY_TOKEN_HEX,
    verifierHash: m.verifierHash,
    scriptRefs: [ref(m.drawReferenceRef), ref(m.verifierReferenceRef)],
    preset: presetOf(m),
  }
}
/** A draw's own terms on the wire: the release preset with the draw's price and cap. */
const drawTerms = (t, m) => ({ ...presetOf(m), price: String(t.price), capacity: Number(t.maxIssued), iterations: Number(t.iterations) })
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
const hexOn = (net) => (a) => addressHex(toBech32(a, net))
const orderView = (hex, o, fill, owner = false) => ({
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
      encode: "Checking the proof's encoding",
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
    terms: drawTerms(t, manifest),
    phase,
    issued,
    prizeLovelace: String(prizeAt(t.price, issued)),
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
      .filter((o) => o.lovelace === orderLovelace(t.price) && !Object.keys(o.assets).length)
      .map((o) => orderView(hexOn(networkOf(manifest.network)), o, actions.includes("order"))),
  }
}
export async function ownedPositions({ all, provider, addressesHex, policy, phaseOf, now, net }) {
  const hex = hexOn(net)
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
        const s = state(drawId)
        // A name outside the receipt grammar, or beyond the most its draw (or
        // the encoding, once the draw is gone) can issue, is not a receipt.
        const bound = s.pot ? Number(s.pot.datum.terms.maxIssued) : Number(BOUNDS.maxTickets)
        if (i === null || i >= bound) continue
        const ph = phase(s),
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
        hex,
        o,
        phase(s) === "sale" && !!s.node && s.node.datum.sold < Number(s.node.datum.terms.maxIssued),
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
