// Browser contract in spec/seal-draw-api-v1.md. Convert the ABI only at the wire boundary.
import { createHash } from "node:crypto"
import { PRESET as p, BOUNDS, FACTORY_TOKEN_HEX, networkOf, orderLovelace, prizeAt, receiptIndex, timingOf, locate, offsetOf } from "../chain/abi.mjs"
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
  // Splits so far: every split adds two nodes, so a counted tree of n nodes
  // had (n − 1) / 2; before the count, the live nodes that split.
  const splits = pot.nodes != null ? (Number(pot.nodes) - 1) / 2 : s.splits
  const issued = Number(pot.status.total ?? (s.nodes.length ? s.sold : past.issued ?? 0))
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
    splits,
    shards: s.nodes.length || (pot.nodes != null ? Number(pot.nodes) - Number(pot.closed) : 0),
    terms: drawTerms(t, manifest),
    phase,
    issued,
    prizeLovelace: String(prizeAt(t.price, issued, splits)),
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
const factsSoldOut = (s) => BigInt(s.node.datum.sold) >= BigInt(s.node.datum.terms.maxIssued)
export async function ownedPositions({ all, provider, addressesHex, policy, phaseOf, now, net }) {
  const hex = hexOn(net)
  const mine = new Set(addressesHex)
  const holds = (a) => mine.has(hex(a))
  const state = (id) => drawState(all, id, policy)
  const phase = (s) => (s.pot ? phaseOf(s, now) : "closed")
  const receipts = []
  for (const address of new Set(addressesHex)) {
    for (const u of await provider.fetchAddressUTxOs(addressBech32(address)))
      for (const { unit, quantity } of u.output.amount) {
        if (!unit.startsWith(policy) || unit.length !== 120 || quantity !== "1") continue
        const drawId = unit.slice(56, 104),
          at = receiptIndex(drawId, unit.slice(56))
        const s = state(drawId)
        // A name outside the receipt grammar, or beyond the most its draw (or
        // the encoding, once the draw is gone) can issue, is not a receipt.
        const bound = s.pot ? Number(s.pot.datum.terms.maxIssued) : Number(BOUNDS.maxTickets)
        if (at === null || at.i >= bound) continue
        const ph = phase(s),
          status = s.pot?.datum.status
        // The winning ticket's node and index, from the frozen tree.
        let won = null
        if (status?.kind === "settled") {
          try {
            won = locate(status.winner, new Map(s.nodes.map((n) => [n.datum.h, n.datum])))
          } catch {
            won = null
          }
        }
        const live = s.byH?.get(at.h)?.datum
        const actions =
          ph === "refund"
            ? live && at.i < live.sold
              ? ["refund"]
              : []
            : ph === "claimable" && won && won.h === at.h && won.i === at.i
              ? ["claim"]
              : ph === "claimed"
                ? // The winning receipt was burned by the claim: any left is losing.
                  ["burnLosing"]
                : []
        // Its draw-wide position, once every shard is merged (pre-order).
        const tree = s.nodes?.length && s.nodes.every((n) => n.datum.frozen != null)
          ? new Map(s.nodes.map((n) => [n.datum.h, n.datum]))
          : null
        let ticket
        try {
          ticket = tree && tree.has(at.h) ? Number(offsetOf(at.h, tree)) + at.i : undefined
        } catch {
          ticket = undefined
        }
        receipts.push({
          ref: refStr(u.input), unit, drawId, index: at.i, node: at.h,
          ...(s.byH?.get(at.h) && { nodeRef: refStr(s.byH.get(at.h).ref) }),
          ...(ticket !== undefined && { ticket }),
          actions,
        })
      }
  }
  const orders = all
    .filter((o) => o.kind === "order" && (holds(o.datum.owner) || holds(o.datum.holder)))
    .map((o) => {
      const s = state(o.datum.drawId)
      return orderView(
        hex,
        o,
        phase(s) === "sale" && !!s.node && !factsSoldOut(s),
        holds(o.datum.owner),
      )
    })
  const creatorDraws = all
    .filter((o) => o.kind === "pot" && holds(o.datum.terms.creator))
    .map((o) => {
      const drawId = o.datum.terms.drawId,
        s = state(drawId),
        ph = phase(s)
      const pot = s.pot.datum
      const reclaimable = pot.nodes != null && Number(pot.closed) === Number(pot.nodes)
      const refunded = s.nodes.length > 0 && s.nodes.every((n) => n.datum.refunded === n.datum.sold)
      return {
        drawId,
        actions:
          (ph === "claimed" || ph === "closed") && reclaimable
            ? ["reclaim"]
            : ph === "refund" && refunded
              ? ["close"]
              : [],
      }
    })
  return { orders, receipts, creatorDraws, past: [], nextCursor: null }
}
