// Service ChainReader (service/ports.ts) over an injected provider. TEST-ADA,
// Preprod only. Provider contract (a thin wrapper over Mesh's
// BlockfrostProvider in production; fakes in tests):
//   fetchAddressUTxOs(bech32) -> Mesh UTxOs (inline datums as plutusData)
//   fetchUTxOs(txHash, index) -> [Mesh UTxO] (with scriptRef when present)
//   get(path) -> parsed JSON, or null for 404; throws on any other failure.
//   Paths used: genesis, blocks/latest, blocks/<height>, txs/<hash>, txs/<hash>/utxos.
// Errors are re-thrown without the provider's message, so no URL or key can
// reach a log.
import { PRESET } from "../chain/abi.mjs"
import { drawState, toBech32 } from "../chain/decode.mjs"
import { addressBech32, addressHex, checkedManifest, classify, jsonSafe, parseRef, refStr, valueDigest } from "./common.mjs"

export const PINNED = { magic: 1, systemStart: 1654041600, height: 5500000 }
const OFFSET = 1_655_683_200n

/** Exclusive slot bound for a POSIX-ms deadline: the slot starting at it. */
export const deadlineSlot = ms => (BigInt(ms) / 1000n - OFFSET).toString()

function guarded(fn) {
  return async (...a) => {
    try { return await fn(...a) } catch (e) {
      if (e?.code === "chain_untrusted") throw e
      throw Object.assign(new Error("provider unavailable"), { code: "provider_unavailable" })
    }
  }
}

/** Draw phase, as frozen in spec/steel-draw-api-v1.md. */
export function phaseOf(s, nowMs) {
  const t = s.pot.datum.terms, st = s.pot.datum.status
  if (st.kind === "claimed") return "claimed"
  if (st.kind === "settled") return s.pot.datum.nodeLive ? "settled" : "claimable" // settled pending sweep vs claimable
  if (!s.pot.datum.nodeLive) return "closed"
  const now = BigInt(nowMs)
  if (now >= t.refundAt) return "refund"
  if (now < t.close) return "sale"
  if (now < t.sealEnd) return "seal"
  return "verifying"
}

export function factsOf(s) {
  const p = s.pot.datum, t = p.terms, n = s.node?.datum
  const settled = p.status.kind !== "open"
  const total = settled ? p.status.total : 0
  // Receipts are bearer tokens in wallets; burns after the claim are not tracked
  // here, so after the claim this is an upper bound (receipts not yet burned).
  const outstanding = n ? n.sold - n.refunded : p.status.kind === "settled" ? total : p.status.kind === "claimed" ? total - 1 : 0
  return {
    closeSlot: deadlineSlot(t.close), sealEnd: deadlineSlot(t.sealEnd), refundAt: deadlineSlot(t.refundAt),
    soldOut: !!n && BigInt(n.sold) >= PRESET.maxIssued,
    merged: !!n && n.frozen != null,
    settled, swept: settled && !p.nodeLive, claimed: p.status.kind === "claimed",
    closed: !settled && !p.nodeLive, outstandingReceipts: Math.max(0, outstanding),
  }
}

function viewOf(s, nowMs) {
  const p = s.pot.datum, t = p.terms, n = s.node?.datum
  const issued = n ? n.sold : p.status.total ?? 0
  return jsonSafe({
    terms: { ...t, creator: undefined, creatorHex: addressHex(toBech32(t.creator)) },
    phase: phaseOf(s, nowMs), issued,
    prizeLovelace: PRESET.seed + BigInt(issued) * PRESET.price,
    contributions: n ? n.contributions : null,
    verification: s.verifies.map(v => ({ ref: refStr(v.ref), phase: v.datum.phase.kind })),
    // Ticket numbers and the winner are one-based in the API; receipt indexes on chain are 0-based.
    ...(p.status.kind !== "open" && { winner: p.status.winner + 1 }),
    historyCursor: null,
  })
}

export function createChainReader({ provider, manifest, clock = { nowMs: () => Date.now() } }) {
  const { ctx, drawAddress, factoryAddress } = checkedManifest(manifest)

  const drawUtxos = async () => (await provider.fetchAddressUTxOs(drawAddress)).map(u => classify(u, ctx))
  const meshUtxo = async r => { const { txHash, outputIndex } = parseRef(r); return (await provider.fetchUTxOs(txHash, outputIndex)).find(u => u.input.outputIndex === outputIndex) ?? null }

  const reader = {
    identity: guarded(async () => {
      const g = await provider.get("genesis")
      const pinned = await provider.get("blocks/" + PINNED.height)
      const tip = await provider.get("blocks/latest")
      return {
        magic: Number(g.network_magic), systemStart: Number(g.system_start),
        pinnedBlock: pinned ? { height: Number(pinned.height), hash: pinned.hash } : null,
        tip: { slot: String(tip.slot), hash: tip.hash, observedAt: new Date(clock.nowMs()).toISOString() },
      }
    }),

    deployment: guarded(async () => {
      const fac = (await provider.fetchAddressUTxOs(factoryAddress)).map(u => classify(u, ctx)).filter(u => u.kind === "factory")
      if (fac.length !== 1) return null
      const f = fac[0]
      return {
        id: manifest.id, manifestDigest: manifest.manifestDigest, capabilities: manifest.capabilities ?? [],
        preset: jsonSafe(PRESET), presetIds: manifest.presetIds ?? ["1"],
        remainingCreates: Number(f.datum.remaining), admissionsEnd: deadlineSlot(f.datum.admissionsEnd), factoryRef: refStr(f.ref),
      }
    }),

    resolveRefs: guarded(async refs => {
      const out = new Map()
      for (const r of refs) {
        const { txHash, outputIndex } = parseRef(r)
        const tx = await provider.get(`txs/${txHash}/utxos`)
        const o = tx?.outputs?.find(x => x.output_index === outputIndex && !x.collateral)
        out.set(r, !o || o.consumed_by_tx ? null : {
          addressHex: addressHex(o.address), valueDigest: valueDigest(o.amount),
          lovelace: String(o.amount.find(a => a.unit === "lovelace")?.quantity ?? "0"), adaOnly: o.amount.every(a => a.unit === "lovelace"),
        })
      }
      return out
    }),

    listDraws: guarded(async ({ deploymentId, phase, cursor, limit }) => {
      if (deploymentId !== manifest.id) return { items: [], nextCursor: null }
      const all = await drawUtxos()
      const now = clock.nowMs()
      const draws = all.filter(u => u.kind === "pot").map(p => drawState(all, p.datum.terms.drawId))
        .filter(s => !phase || phaseOf(s, now) === phase)
        .sort((a, b) => (a.pot.datum.terms.close < b.pot.datum.terms.close ? 1 : -1))
      const start = cursor ? Number(cursor) : 0
      const items = draws.slice(start, start + limit).map(s => ({ id: s.pot.datum.terms.drawId, ...viewOf(s, now) }))
      return { items, nextCursor: start + limit < draws.length ? String(start + limit) : null }
    }),

    getDraw: guarded(async (deploymentId, drawId) => {
      if (deploymentId !== manifest.id) return null
      const s = drawState(await drawUtxos(), drawId)
      if (!s.pot) return null
      return { id: drawId, deploymentId, stateRef: refStr((s.node ?? s.pot).ref), facts: factsOf(s), view: viewOf(s, clock.nowMs()) }
    }),

    positions: guarded(async ({ deploymentId, addressesHex }) => {
      if (deploymentId !== null && deploymentId !== manifest.id) return { orders: [], receipts: [], creatorDraws: [], past: [], nextCursor: null }
      const mine = new Set(addressesHex)
      const keys = new Set(addressesHex.map(addressBech32))
      const all = await drawUtxos()
      const ownsAddr = a => a && mine.has(addressHex(toBech32(a)))
      const receipts = []
      for (const b of keys) {
        for (const u of await provider.fetchAddressUTxOs(b)) {
          for (const a of u.output.amount) if (a.unit.startsWith(ctx.policy) && a.unit.length === 56 + 64) receipts.push({ ref: refStr(u.input), unit: a.unit, drawId: a.unit.slice(56, 104), number: Number.parseInt(a.unit.slice(108, 114), 16) + 1 })
        }
      }
      return {
        orders: all.filter(u => u.kind === "order" && (ownsAddr(u.datum.owner) || ownsAddr(u.datum.holder))).map(u => ({ ref: refStr(u.ref), drawId: u.datum.drawId })),
        receipts,
        creatorDraws: all.filter(u => u.kind === "pot" && ownsAddr(u.datum.terms.creator)).map(u => ({ drawId: u.datum.terms.drawId, potRef: refStr(u.ref) })),
        past: [], nextCursor: null,
      }
    }),

    /** A transaction's outputs as included (for effect checks); null when unknown. */
    txOutputs: async txHash => {
      try {
        const tx = await provider.get(`txs/${txHash}/utxos`)
        return tx?.outputs?.filter(o => !o.collateral).map(o => ({ index: o.output_index, address: o.address, amount: o.amount, inlineDatum: o.inline_datum ?? null })) ?? null
      } catch { return null }
    },

    txStatus: async (txHash, _ctx) => {
      try {
        const tx = await provider.get("txs/" + txHash)
        const tip = await provider.get("blocks/latest")
        if (!tx) return { kind: "not_seen", tipSlot: String(tip.slot), secondSource: null }
        return { kind: "included", blockHash: tx.block, slot: String(tx.slot), depth: Number(tip.height) - Number(tx.block_height) + 1, validContract: tx.valid_contract !== false }
      } catch { return { kind: "unavailable", reason: "provider unavailable" } }
    },

    // Used by the builder and the worker, not by the service.
    meshUtxo: guarded(meshUtxo),
    drawState: guarded(async drawId => drawState(await drawUtxos(), drawId)),
    factory: guarded(async () => (await provider.fetchAddressUTxOs(factoryAddress)).map(u => classify(u, ctx)).find(u => u.kind === "factory") ?? null),
    settings: guarded(async () => {
      const unit = manifest.settings.policy + manifest.settings.name
      return (await provider.fetchAddressUTxOs(manifest.settings.address)).find(u => u.output.amount.some(a => a.unit === unit && a.quantity === "1")) ?? null
    }),
    scripts: guarded(async () => {
      const reference = await meshUtxo(manifest.drawReferenceRef)
      if (!reference?.output.scriptRef) throw Error("draw reference script missing")
      return { draw: { reference }, factory: { code: manifest.factoryScriptCbor } }
    }),
    ctx,
    manifest,
  }
  return reader
}
