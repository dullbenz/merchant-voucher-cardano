// Service TxBuilder (service/ports.ts) over the chain plans. TEST-ADA,
// Preprod only. Injected: reader (chain-reader.mjs), meshBuilder (MeshJS
// 2.0.1 TxBuilder: build(parts, { payer })), evaluate (see common.mjs).
// It builds unsigned bodies for the user's own wallet; it never signs, never
// holds a key and never alters a body after building it. `ApiError` is the
// service's class (service/errors.ts), injected so this module needs no TS build.
import { addWitnesses, signedKeyHashes } from "@meshsdk/core"
import { resolveTxHash } from "@meshsdk/core"
import * as P from "../chain/plans.mjs"
import { parseAddress } from "../chain/decode.mjs"
import { slotStartMs } from "../chain/mesh.mjs"
import { addressBech32, buildEvaluated, checkedManifest, classify, jsonSafe, refStr, ScriptRejected, withinWindow } from "./common.mjs"

const MAX_TX_BYTES = 16_384

function planError(e, ApiError) {
  if (e instanceof ApiError) return e
  if (e?.code === "wrong_phase") return new ApiError("wrong_phase", e.message)
  return null
}

function keyAddress(hex, ApiError) {
  const a = parseAddress(addressBech32(hex))
  if (!a.key || a.script || a.unsupported) throw new ApiError("wrong_account", "The wallet address must be a key address")
  return a
}

export function createTxBuilder({ reader, meshBuilder, evaluate, ApiError }) {
  const manifest = reader.manifest
  const { ctx } = checkedManifest(manifest)

  async function live(ref, what) {
    const r = await reader.resolveRefs([ref])
    const u = r.get(ref) ? await reader.meshUtxo(ref) : null
    if (!u) throw new ApiError("contention", `The ${what} is already spent. Refresh and try again.`)
    return classify(u, ctx)
  }

  async function drawOf(drawId) {
    const s = await reader.drawState(drawId)
    if (!s.pot) throw new ApiError("not_found", "Unknown draw")
    return s
  }

  /** IntentParams -> plan, from current chain state. */
  async function planFor(req, nowMs) {
    const p = req.params
    const wallet = keyAddress(req.wallet.changeHex, ApiError)
    switch (req.action) {
      case "create": {
        if (p.presetId !== "1") throw new ApiError("not_found", "Unknown preset")
        if (!req.wallet.utxoRefs.includes(p.creatorSeedRef)) throw new ApiError("wrong_account", "The seed must be one of the wallet's verified inputs")
        const seed = await live(p.creatorSeedRef, "seed input")
        const factory = await reader.factory()
        const settings = await reader.settings()
        if (!factory || !settings) throw new ApiError("blueprint_unavailable", "Factory or Settings not found")
        return P.create(ctx, { creator: seed.address, seed, factory, settings: { mesh: settings, ref: { txHash: settings.input.txHash, outputIndex: settings.input.outputIndex } }, nowMs })
      }
      case "order": {
        await drawOf(p.drawId)
        return P.placeOrder(ctx, { drawId: p.drawId, owner: wallet, holder: keyAddress(req.wallet.receiveHex, ApiError) })
      }
      case "fill": {
        const s = await drawOf(p.drawId)
        if (!s.node) throw new ApiError("wrong_phase", "Sale closed")
        return P.fill(ctx, { node: s.node, order: await live(p.orderRef, "order"), nowMs })
      }
      case "cancel": return P.cancel(ctx, { order: await live(p.orderRef, "order") })
      case "contribute": {
        const s = await drawOf(p.drawId)
        if (!s.node) throw new ApiError("wrong_phase", "No live node")
        return P.contribute(ctx, { node: s.node, nonce: p.nonceHex32, nowMs })
      }
      case "claim": {
        const s = await drawOf(p.drawId)
        return P.claim(ctx, { pot: s.pot, receipt: await live(p.receiptRef, "receipt") })
      }
      case "refund": {
        const s = await drawOf(p.drawId)
        if (!s.node) throw new ApiError("wrong_phase", "No live node")
        return P.refund(ctx, { node: s.node, pot: s.pot, receipt: await live(p.receiptRef, "receipt"), name: nameOf(p.unit), nowMs })
      }
      case "burnLosing": {
        const s = await drawOf(p.drawId)
        return P.burnLosing(ctx, { pot: s.pot, receipt: await live(p.receiptRef, "receipt"), name: nameOf(p.unit) })
      }
      case "close": {
        const s = await drawOf(p.drawId)
        if (!s.node || refStr(s.node.ref) !== p.nodeRef) throw new ApiError("contention", "The node changed. Refresh and try again.", { latestRef: s.node ? refStr(s.node.ref) : undefined })
        return P.close(ctx, { pot: s.pot, node: s.node, nowMs })
      }
      case "reclaim": {
        const s = await drawOf(p.drawId)
        if (refStr(s.pot.ref) !== p.potRef) throw new ApiError("contention", "The pot changed. Refresh and try again.", { latestRef: refStr(s.pot.ref) })
        return P.reclaim(ctx, { pot: s.pot })
      }
      default: throw new ApiError("malformed", "Unknown action")
    }
  }
  const nameOf = unit => {
    if (!unit.startsWith(ctx.policy)) throw new ApiError("wrong_phase", "Not a token of this draw policy")
    return unit.slice(56)
  }

  return {
    async build(req) {
      if (req.deploymentId !== manifest.id || req.manifestDigest !== manifest.manifestDigest) throw new ApiError("release_digest_changed", "The release changed. Refresh.")
      // Every expected ref must still be unspent at build time.
      const expected = await reader.resolveRefs(req.expectedRefs)
      if (req.expectedRefs.some(r => !expected.get(r))) {
        const s = req.params.drawId ? await reader.drawState(req.params.drawId) : null
        const latest = s?.node ?? s?.pot
        throw new ApiError("contention", "An expected output is already spent. Refresh and try again.", { latestRef: latest ? refStr(latest.ref) : undefined })
      }
      const nowMs = slotStartMs(req.window.lowerSlot)
      let plan
      try { plan = withinWindow(await planFor(req, nowMs), req.window) } catch (e) { throw planError(e, ApiError) ?? e }

      const walletUtxos = []
      const walletRefs = [...new Set([...req.wallet.utxoRefs, ...req.wallet.collateralRefs])]
      const liveRefs = await reader.resolveRefs(walletRefs)
      for (const r of walletRefs) {
        const u = liveRefs.get(r) ? await reader.meshUtxo(r) : null
        if (u && !plan.spends.some(s => refStr(s.utxo.ref) === r)) walletUtxos.push(u)
      }
      const payer = { changeAddress: addressBech32(req.wallet.changeHex), utxos: walletUtxos }
      let result
      try {
        result = await buildEvaluated({ meshBuilder, evaluate, plan, scripts: await reader.scripts(), payer })
      } catch (e) {
        if (e instanceof ScriptRejected) throw new ApiError("evaluation_failed", "The validator rejected this transaction.")
        const code = String(e?.code ?? "")
        if (code.includes("COLLATERAL")) throw new ApiError("insufficient_collateral", "Add an ADA-only collateral input in Lace.")
        if (code.includes("INSUFFICIENT")) throw new ApiError("insufficient_inputs", "The wallet cannot cover this transaction.")
        throw e
      }
      const b = result.built
      if (b.tx.length / 2 > MAX_TX_BYTES) throw new ApiError("evaluation_failed", "Transaction exceeds 16,384 bytes")
      if (b.fee > BigInt(req.feeCapLovelace)) throw new ApiError("fee_cap_exceeded", `The network fee ${b.fee} exceeds the cap ${req.feeCapLovelace}.`)

      const mine = new Set([req.wallet.changeHex, req.wallet.receiveHex].map(h => addressBech32(h)))
      const lovelace = list => list.filter(u => mine.has(u.address)).reduce((s, u) => s + BigInt(u.value.lovelace ?? 0n), 0n)
      const spent = lovelace(b.inputs), back = lovelace([...b.outputs, ...(b.change ?? [])])
      return {
        bodyHash: b.txHash,
        unsignedTxCbor: b.tx,
        requiredSigners: [...b.signers.keyHashes],
        inputs: b.inputs.map(u => `${u.txHash}#${u.outputIndex}`),
        outputs: jsonSafe(b.outputs.map(o => ({ address: o.address, value: o.value, change: !!o.change }))),
        expectedEffects: jsonSafe({ action: req.action, drawId: plan.drawId ?? req.params.drawId ?? null, receipt: plan.receipt ?? null, executionUnits: { mem: result.mem, steps: result.steps } }),
        feeLovelace: b.fee.toString(),
        totalCollateral: b.collateral ? b.collateral.total.toString() : null,
        collateralReturn: b.collateral?.return ? jsonSafe(b.collateral.return) : null,
        walletNet: { spentLovelace: spent.toString(), returnedLovelace: back.toString(), netDirection: back >= spent ? "in" : "out", netLovelace: (back >= spent ? back - spent : spent - back).toString() },
      }
    },

    async assemble({ bodyHash, unsignedTxCbor, requiredSigners, witnessSetCbor }) {
      try {
        if (resolveTxHash(unsignedTxCbor) !== bodyHash) return { ok: false, reason: "stored body does not match its hash" }
        const signed = await addWitnesses(unsignedTxCbor, witnessSetCbor)
        const txHash = resolveTxHash(signed)
        if (txHash !== bodyHash) return { ok: false, reason: "the body changed" }
        const signers = new Set(await signedKeyHashes(signed))
        const missing = requiredSigners.filter(k => !signers.has(k))
        if (missing.length) return { ok: false, reason: `missing ${missing.length} required signature(s)` }
        return { ok: true, txHash, signedTxCbor: signed }
      } catch {
        return { ok: false, reason: "witness set does not decode" }
      }
    },
  }
}
