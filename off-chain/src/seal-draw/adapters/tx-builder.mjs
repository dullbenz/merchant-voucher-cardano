// Service TxBuilder (service/ports.ts) over the chain plans, on the
// deployment's network. Injected: reader (chain-reader.mjs), meshBuilder (MeshJS
// 2.0.1 TxBuilder: build(parts, { payer })), evaluate (see common.mjs).
// It builds unsigned bodies for the user's own wallet; it never signs, never
// holds a key and never alters a body after building it. `ApiError` is the
// service's class (service/errors.ts), injected so this module needs no TS build.
import { Transaction, TransactionWitnessSet, blake2b } from "@meshsdk/core-cst"
import { verify, createPublicKey } from "node:crypto"
import { addWitnesses } from "@meshsdk/core"
import { resolveTxHash } from "@meshsdk/core"
import * as P from "../chain/plans.mjs"
import { decodeDatum, parseAddress } from "../chain/decode.mjs"
import { receiptIndex } from "../chain/abi.mjs"
import { slotStartMs } from "../chain/mesh.mjs"
import { addressBech32, buildEvaluated, checkedManifest, classify, jsonSafe, refStr, ScriptRejected, withinWindow } from "./common.mjs"

export function wireOutput(o){
  const datum=o.datum()
  const datumHash=datum?.asInlineData()?blake2b.hash(datum.asInlineData().toCbor(),32):datum?.asDataHash()
  return {addressHex:o.address().toBytes(),lovelace:String(o.amount().coin()),assets:jsonSafe(Object.fromEntries(o.amount().multiasset()??[])),...(datumHash&&{datumHash})}
}
const MAX_TX_BYTES = 16_384

function planError(e, ApiError) {
  if (e instanceof ApiError) return e
  if (e?.code === "wrong_phase") return new ApiError("wrong_phase", e.message)
  if (e?.code === "invalid_terms") return new ApiError("malformed", e.message)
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
  const net = ctx.network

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
    if (p.receiptRef && !req.wallet.utxoRefs.includes(p.receiptRef)) throw new ApiError("wrong_account","Receipt is not in this wallet")
    if (p.orderRef) {
      const order = await live(p.orderRef, "order")
      if (order.kind !== "order" || order.datum.drawId !== p.drawId) throw new ApiError("contention","Order is not available for this draw")
    }
    switch (req.action) {
      case "create": {
        if (!req.wallet.utxoRefs.includes(p.creatorSeedRef)) throw new ApiError("wrong_account", "The seed must be one of the wallet's verified inputs")
        const seed = await live(p.creatorSeedRef, "seed input")
        const factory = await reader.factory()
        const settings = await reader.settings()
        if (!factory || !settings) throw new ApiError("blueprint_unavailable", "Factory or Settings not found")
        if (![refStr(factory.ref), refStr(settings.input)].every(r=>req.expectedRefs.includes(r))) throw new ApiError("contention","Settings or factory changed. Refresh.")
        const params = decodeDatum("settings", settings.output.plutusData ?? "")
        if (!params) throw new ApiError("blueprint_unavailable", "Settings could not be read")
        const read = { mesh: settings, ref: { txHash: settings.input.txHash, outputIndex: settings.input.outputIndex }, datum: params }
        return P.create(ctx, { creator: seed.address, seed, factory, settings: read, nowMs, price: p.priceLovelace, close: p.closeMs, maxIssued: p.maxIssued })
      }
      case "order": {
        const s = await drawOf(p.drawId)
        return P.placeOrder(ctx, { terms: s.pot.datum.terms, owner: wallet, holder: wallet })
      }
      case "fill": {
        const s = await drawOf(p.drawId)
        const node = P.fillTarget(s)
        if (!node) throw new ApiError("wrong_phase", "Sale closed")
        return P.fill(ctx, { node, order: await live(p.orderRef, "order"), nowMs })
      }
      case "cancel": return P.cancel(ctx, { order: await live(p.orderRef, "order") })
      case "contribute": {
        const s = await drawOf(p.drawId)
        const node = s.nodes.find(u => u.datum.frozen == null)
        if (!node) throw new ApiError("wrong_phase", "No open node")
        return P.contribute(ctx, { node, nonce: p.nonceHex32, nowMs })
      }
      case "claim": {
        const s = await drawOf(p.drawId)
        return P.claim(ctx, { pot: s.pot, receipt: await live(p.receiptRef, "receipt"), byH: s.byH })
      }
      case "refund": {
        const s = await drawOf(p.drawId)
        const name = nameOf(p.unit)
        const at = receiptIndex(s.pot.datum.terms.drawId, name)
        const node = at && s.byH.get(at.h)
        if (!node) throw new ApiError("wrong_phase", "The receipt's node is not live")
        return P.refund(ctx, { node, pot: s.pot, receipt: await live(p.receiptRef, "receipt"), name, nowMs })
      }
      case "burnLosing": {
        const s = await drawOf(p.drawId)
        return P.burnLosing(ctx, { pot: s.pot, receipt: await live(p.receiptRef, "receipt"), name: nameOf(p.unit) })
      }
      case "close": {
        const s = await drawOf(p.drawId)
        // The creator's close: record the node count once, then close the
        // refunded nodes a few at a time (each deposit back to its payer).
        if (refStr(s.pot.ref) !== p.potRef)
          throw new ApiError("contention", "The draw changed. Refresh and try again.", { latestRef: refStr(s.pot.ref) })
        if (s.pot.datum.nodes == null) {
          if (s.node?.datum.frozen == null) throw new ApiError("wrong_phase", "The tree is not frozen yet; the operator merges it first")
          return P.count(ctx, { pot: s.pot, node: s.node })
        }
        const ready = P.closable(s).slice(0, P.BATCH.close)
        if (!ready.length) throw new ApiError("wrong_phase", "No node can close yet")
        return P.close(ctx, { pot: s.pot, nodes: ready, nowMs })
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
      const nowMs = slotStartMs(req.window.lowerSlot, net)
      let plan
      try { plan = withinWindow(await planFor(req, nowMs), req.window, net) } catch (e) { throw planError(e, ApiError) ?? e }

      const walletUtxos = []
      const walletRefs = [...new Set([...req.wallet.utxoRefs, ...req.wallet.collateralRefs])]
      const liveRefs = await reader.resolveRefs(walletRefs)
      for (const r of walletRefs) {
        const u = liveRefs.get(r) ? await reader.meshUtxo(r) : null
        if (u && !plan.spends.some(s => refStr(s.utxo.ref) === r)) walletUtxos.push(u)
      }
      const isReserved = u => req.wallet.collateralRefs.includes(refStr(u.input))
      const reserved = walletUtxos.find(u=>isReserved(u) && u.output.amount.length === 1 && u.output.amount[0].unit==="lovelace")
      if(req.action!=="order" && !reserved) throw new ApiError("insufficient_collateral","Reserve ADA collateral in Lace")
      const payer = { changeAddress: addressBech32(req.wallet.changeHex), utxos: walletUtxos.filter(u=>!isReserved(u)), reserved }
      let result
      try {
        result = await buildEvaluated({ meshBuilder, evaluate, plan, scripts: await reader.scripts(), net, payer })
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

      // Mesh outputs already contain change. Review the original body in ledger order.
      const body = Transaction.fromCbor(b.tx).body()
      const inputs = body.inputs().values().map(r=>r.transactionId()+"#"+r.index())
      const outputs = body.outputs().map(wireOutput)
      const spent = inputs.reduce((sum,r)=>sum+BigInt(liveRefs.get(r)?.lovelace??0),0n)
      const mine = new Set([req.wallet.changeHex,req.wallet.receiveHex,...[...liveRefs.values()].map(o=>o?.addressHex)])
      const back = outputs.reduce((sum,o)=>sum+(mine.has(o.addressHex)?BigInt(o.lovelace):0n),0n)
      return {
        bodyHash: b.txHash, unsignedTxCbor: b.tx,
        requiredSigners: body.requiredSigners()?.values().map(x=>x.toCore())??[],
        inputs,outputs,
        expectedEffects: jsonSafe({ action:req.action,drawId:plan.drawId??req.params.drawId,description:req.action,receipt:plan.receipt??null,executionUnits:{mem:result.mem,steps:result.steps} }),
        feeLovelace:String(body.fee()),totalCollateral:String(body.totalCollateral()??0n),
        collateralReturn:body.collateralReturn()?wireOutput(body.collateralReturn()):null,
        walletNet:String(back-spent),
      }
    },

    async assemble({ bodyHash, unsignedTxCbor, requiredSigners, witnessSetCbor }) {
      try {
        if (resolveTxHash(unsignedTxCbor) !== bodyHash) return { ok: false, reason: "stored body does not match its hash" }
        const signed = await addWitnesses(unsignedTxCbor, witnessSetCbor)
        const txHash = resolveTxHash(signed)
        if (txHash !== bodyHash) return { ok: false, reason: "the body changed" }
        const ws=TransactionWitnessSet.fromCbor(witnessSetCbor)
        if (Object.entries(ws.toCore()).some(([k,v])=>k!=="signatures"&&v?.length)) return {ok:false,reason:"unexpected witness type"}
        const signers=new Set()
        for(const [pub,sig] of ws.toCore().signatures){
          const key=createPublicKey({key:Buffer.from("302a300506032b6570032100"+pub,"hex"),format:"der",type:"spki"})
          if(!verify(null,Buffer.from(bodyHash,"hex"),key,Buffer.from(sig,"hex")))return {ok:false,reason:"invalid signature"}
          signers.add(blake2b.hash(pub,28))
        }
        const body=Transaction.fromCbor(unsignedTxCbor).body()
        const spending=[...body.inputs().values(),...(body.collateral()?.values()??[])].map(r=>r.transactionId()+"#"+r.index())
        const live=await reader.resolveRefs(spending)
        const need=new Set(requiredSigners)
        for (const r of spending) {
          const input=live.get(r)
          if(!input)return {ok:false,reason:"input unavailable"}
          if(/^(00|20|60)/.test(input.addressHex))need.add(input.addressHex.slice(2,58))
        }
        const missing = [...need].filter(k => !signers.has(k))
        if (missing.length) return { ok: false, reason: `missing ${missing.length} required signature(s)` }
        return { ok: true, txHash, signedTxCbor: signed }
      } catch {
        return { ok: false, reason: "witness set does not decode" }
      }
    },
  }
}
