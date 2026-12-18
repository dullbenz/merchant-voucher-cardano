// Service ChainReader (service/ports.ts) over an injected provider, on the
// deployment's network. Provider contract (a thin wrapper over Mesh's
// BlockfrostProvider in production; fakes in tests):
//   fetchAddressUTxOs(bech32) -> Mesh UTxOs (inline datums as plutusData)
//   fetchUTxOs(txHash, index) -> [Mesh UTxO] (with scriptRef when present)
//   get(path) -> parsed JSON, or null for 404; throws on any other failure.
//   Paths used: genesis, blocks/latest, blocks/<height>, txs/<hash>, txs/<hash>/utxos.
// Errors are re-thrown without the provider's message, so no URL or key can
// reach a log.
import { resolveTxHash, Transaction, toTxUnspentOutput } from "@meshsdk/core-cst"
import { publicManifest,view,ownedPositions } from "./wire.mjs"
import { decodeDatum, drawState } from "../chain/decode.mjs"
import { identityOf } from "../host/connect.mjs"
import { addressBech32, addressHex, checkedManifest, classify, parseRef, refStr, valueDigest } from "./common.mjs"

/** Address UTxO pages (100 each) read per claimed wallet address before falling back to per-transaction reads. */
const ADDRESS_PAGES = 20

/** Exclusive slot bound on `net` for a POSIX-ms deadline: the slot starting at it. */
export const deadlineSlot = (ms, net) => (BigInt(ms) / 1000n - net.slotOffset).toString()

function guarded(fn) {
  return async (...a) => {
    try { return await fn(...a) } catch (e) {
      if (e?.code === "chain_untrusted" || e?.code === "bad_cursor") throw e
      // Keep the provider's transient marking so a read loop can retry instead of stopping.
      throw Object.assign(new Error("provider unavailable"), { code: "provider_unavailable", transient: e?.transient === true })
    }
  }
}

/** Draw phase names used by /draws?phase= (service README, item 11). */
export function phaseOf(s, nowMs) {
  const p = s.pot.datum, t = p.terms, st = p.status
  if (st.kind === "claimed") return "claimed"
  if (st.kind === "settled") return "claimable"
  if (p.nodes != null && Number(p.closed) === Number(p.nodes)) return "closed"
  const now = BigInt(nowMs)
  if (now >= t.refundAt) return "refund"
  if (now < t.close) return "sale"
  if (now < t.sealEnd) return "seal"
  return "verifying"
}

export function factsOf(s, net) {
  const p = s.pot.datum, t = p.terms, n = s.node?.datum
  const settled = p.status.kind !== "open"
  const total = settled ? p.status.total : 0
  // Receipts are bearer tokens in wallets; burns after the claim are not tracked
  // here, so after the claim this is an upper bound (receipts not yet burned).
  const live = s.nodes.reduce((a, u) => a + u.datum.sold - u.datum.refunded, 0)
  const outstanding = !settled ? live : p.status.kind === "settled" ? total : total - 1
  const closed = !settled && p.nodes != null && Number(p.closed) === Number(p.nodes)
  return {
    closeSlot: deadlineSlot(t.close, net), sealEnd: deadlineSlot(t.sealEnd, net), refundAt: deadlineSlot(t.refundAt, net),
    // Only a capped draw (one node, never split) can sell out.
    soldOut: !!n && BigInt(n.sold) >= BigInt(t.maxIssued),
    merged: !!n && n.frozen != null,
    settled, swept: p.status.kind === "claimed" && s.nodes.length === 0, claimed: p.status.kind === "claimed",
    closed, outstandingReceipts: Math.max(0, outstanding),
  }
}

// Check the original body against inclusion history. The live UTxO set alone
// cannot prove a fill or a claim after its output has already been spent.
function effectsOf(hash, cbor, slot, outputs) {
  if (!cbor || !outputs) return "pending"
  if (resolveTxHash(cbor) !== hash) return "mismatch"
  const body = Transaction.fromCbor(cbor).body()
  const expected = body.outputs()
  if (BigInt(slot) < BigInt(body.validityStartInterval() ?? 0) ||
      BigInt(slot) >= BigInt(body.ttl() ?? 0) || expected.length !== outputs.length) return "mismatch"
  for (const [i, out] of expected.entries()) {
    const o = outputs.find(x => x.index === i)
    if (!o) return "mismatch"
    const historical = toTxUnspentOutput({
      input: { txHash: hash, outputIndex: i },
      output: { address: o.address, amount: o.amount, ...(o.inlineDatum && { plutusData: o.inlineDatum }) },
    })
    if (historical.output().toCbor() !== out.toCbor()) return "mismatch"
  }
  return "verified"
}

export function createChainReader({ provider, manifest, clock = { nowMs: () => Date.now() } }) {
  const { ctx, drawAddress, factoryAddress } = checkedManifest(manifest)
  const net = ctx.network
  const pinned = identityOf(net.name).block

  const drawUtxos = async () => (await provider.fetchAddressUTxOs(drawAddress)).map(u => classify(u, ctx))
  const meshUtxo = async r => { const { txHash, outputIndex } = parseRef(r); return (await provider.fetchUTxOs(txHash, outputIndex)).find(u => u.input.outputIndex === outputIndex) ?? null }

  const describe=async s=>{
    const {tip}=await reader.identity()
    const history=await provider.drawHistory?.(s.pot.datum.terms.drawId)
    return view(s,phaseOf(s,clock.nowMs()),factsOf(s,net),manifest,tip,history)
  }
  const reader = {
    identity: guarded(async () => {
      const [g, block, tip] = await Promise.all([provider.get("genesis"), provider.get("blocks/" + pinned.height), provider.get("blocks/latest")])
      return {
        magic: Number(g.network_magic), systemStart: Number(g.system_start),
        pinnedBlock: block ? { height: Number(block.height), hash: block.hash } : null,
        tip: { slot: String(tip.slot), hash: tip.hash, observedAt: new Date(clock.nowMs()).toISOString() },
      }
    }),

    deployment: guarded(async () => {
      const fac = (await provider.fetchAddressUTxOs(factoryAddress)).map(u => classify(u, ctx)).filter(u => u.kind === "factory")
      if (fac.length !== 1) return null
      const f = fac[0]
      const safe=publicManifest(manifest)
      if(f.assets[safe.factoryUnit]!==1n||f.datum.drawPolicy!==ctx.policy||String(f.datum.preset)!==safe.preset.id)return null
      const settings=await reader.settings()
      const params=settings?decodeDatum("settings",settings.output.plutusData??""):null
      return {
        id: manifest.id, manifestDigest: manifest.manifestDigest, capabilities: manifest.capabilities ?? [],
        ...safe, settingsRef:settings?refStr(settings.input):undefined, presetIds: [safe.preset.id],
        ...(params && { settings: { paused: params.pauseNewDraws, minPrice: String(params.minTicketPrice), minSaleSeconds: Number(params.minSaleMs / 1000n), maxSaleSeconds: Number(params.maxSaleMs / 1000n) } }),
        factoryRef: refStr(f.ref),
      }
    }),

    /**
     * The live output behind each ref, or null when it is spent or unknown.
     * `claimed` (ref -> address hex, optional) lets the reader list each
     * claimed address's UTxOs once instead of reading every transaction; a
     * ref missing there is read on its own, so a wrong claim is never trusted.
     */
    resolveRefs: guarded(async (refs, claimed = new Map()) => {
      const out = new Map()
      const shape = (address, amount) => ({
        addressHex: addressHex(address), valueDigest: valueDigest(amount),
        lovelace: String(amount.find(a => a.unit === "lovelace")?.quantity ?? "0"), adaOnly: amount.every(a => a.unit === "lovelace"),
      })
      const byAddress = new Map()
      for (const r of refs) {
        const hex = claimed.get(r)
        if (typeof hex !== "string" || !/^[0-9a-f]{58,}$/.test(hex)) continue
        if (!byAddress.has(hex)) byAddress.set(hex, new Set())
        byAddress.get(hex).add(r)
      }
      await Promise.all([...byAddress].map(async ([hex, wanted]) => {
        let bech
        try { bech = addressBech32(hex) } catch { return }
        for (let page = 1; page <= ADDRESS_PAGES && wanted.size > 0; page++) {
          let rows
          try { rows = await provider.get(`addresses/${bech}/utxos?count=100&page=${page}`) } catch (e) {
            if (e?.status === 404 || /\b404\b/.test(String(e?.message))) return
            throw e
          }
          if (!Array.isArray(rows)) return
          for (const u of rows) {
            const r = `${u.tx_hash}#${u.output_index}`
            if (wanted.delete(r)) out.set(r, shape(u.address ?? bech, u.amount))
          }
          if (rows.length < 100) return
        }
      }))
      // Spent, at another address, or beyond the listed pages: read the transaction.
      const rest = refs.filter(r => !out.has(r))
      for (let i = 0; i < rest.length; i += 8) {
        await Promise.all(rest.slice(i, i + 8).map(async r => {
          const { txHash, outputIndex } = parseRef(r)
          const tx = await provider.get(`txs/${txHash}/utxos`)
          const o = tx?.outputs?.find(x => x.output_index === outputIndex && !x.collateral)
          out.set(r, !o || o.consumed_by_tx ? null : shape(o.address, o.amount))
        }))
      }
      return out
    }),

    listDraws: guarded(async ({ deploymentId, phase, cursor, limit }) => {
      if (deploymentId !== manifest.id) return { items: [], nextCursor: null }
      // A cursor this reader did not issue is an error, never a silent restart.
      if (cursor != null && !/^(0|[1-9]\d{0,8})$/.test(cursor)) throw Object.assign(Error("unknown cursor"), { code: "bad_cursor" })
      const all = await drawUtxos()
      const now = clock.nowMs()
      const draws = all.filter(u => u.kind === "pot").map(p => drawState(all, p.datum.terms.drawId, ctx.policy))
        .filter(s => !phase || phaseOf(s, now) === phase)
        .sort((a, b) => (a.pot.datum.terms.close < b.pot.datum.terms.close ? 1 : -1))
      const start = cursor ? Number(cursor) : 0
      const items = await Promise.all(draws.slice(start,start+limit).map(describe))
      return { items, nextCursor: start + limit < draws.length ? String(start + limit) : null }
    }),

    getDraw: guarded(async (deploymentId, drawId) => {
      if (deploymentId !== manifest.id) return null
      const s = drawState(await drawUtxos(), drawId, ctx.policy)
      if (!s.pot) return null
      return { id: drawId, deploymentId, stateRef: refStr(s.pot.ref), facts: factsOf(s, net), view: await describe(s) }
    }),

    positions: guarded(async ({ deploymentId, addressesHex }) => {
      if (deploymentId !== null && deploymentId !== manifest.id) return { orders: [], receipts: [], creatorDraws: [], past: [], nextCursor: null }
      return ownedPositions({all:await drawUtxos(),provider,addressesHex,policy:ctx.policy,phaseOf,now:clock.nowMs(),net})
    }),

    /** A transaction's outputs as included (for effect checks); null when unknown. */
    txOutputs: async txHash => {
      try {
        const tx = await provider.get(`txs/${txHash}/utxos`)
        return tx?.outputs?.filter(o => !o.collateral).map(o => ({ index: o.output_index, address: o.address, amount: o.amount, inlineDatum: o.inline_datum ?? null })) ?? null
      } catch { return null }
    },

    txStatus: async (txHash, { unsignedTxCbor } = {}) => {
      try {
        const tx = await provider.get("txs/" + txHash)
        const tip = await provider.get("blocks/latest")
        if (!tx) return { kind: "not_seen", tipSlot: String(tip.slot), secondSource: null }
        const depth = Number(tip.height) - Number(tx.block_height) + 1
        if (typeof tx.valid_contract !== "boolean" || !Number.isSafeInteger(depth) || depth < 1 ||
            !Number.isSafeInteger(tx.slot) || !/^[0-9a-f]{64}$/.test(tx.block)) {
          return { kind: "unavailable", reason: "incomplete inclusion evidence" }
        }
        let effects = "pending"
        if (unsignedTxCbor) {
          const block = await provider.get("blocks/" + tx.block_height)
          if (!block || block.hash !== tx.block || Number(block.slot) !== tx.slot)
            return { kind: "unavailable", reason: "inclusion block not verified" }
          if (tx.valid_contract) effects = effectsOf(txHash, unsignedTxCbor, tx.slot, await reader.txOutputs(txHash))
        }
        return { kind: "included", blockHash: tx.block, slot: String(tx.slot), depth, validContract: tx.valid_contract, effects }
      } catch { return { kind: "unavailable", reason: "provider unavailable" } }
    },

    // Used by the builder and the worker, not by the service.
    meshUtxo: guarded(meshUtxo),
    drawState: guarded(async drawId => drawState(await drawUtxos(), drawId, ctx.policy)),
    factory: guarded(async () => (await provider.fetchAddressUTxOs(factoryAddress)).map(u => classify(u, ctx)).find(u => u.kind === "factory") ?? null),
    settings: guarded(async () => {
      const unit = manifest.settings.policy + manifest.settings.name
      return (await provider.fetchAddressUTxOs(manifest.settings.address)).find(u => u.output.amount.some(a => a.unit === unit && a.quantity === "1")) ?? null
    }),
    scripts: guarded(async () => {
      const [drawRef, verifierRef] = publicManifest(manifest).scriptRefs
      const draw = await meshUtxo(drawRef), verifier = await meshUtxo(verifierRef)
      if (!draw?.output.scriptRef || !verifier?.output.scriptRef) throw Error("reference script missing")
      return { draw: { reference: draw }, verifier: { reference: verifier } }
    }),
    ctx,
    manifest,
  }
  return reader
}
