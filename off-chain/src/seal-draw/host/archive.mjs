// Read-only results of finished draws of the pinned SealDraw release, on the
// network its deployment record names. Never used for transaction
// construction, authorization, signing, or submission.
import { PRESET, nodeName, receiptName, potData, prizeAt } from "../chain/abi.mjs"
import { decodeDatum, toBech32 } from "../chain/decode.mjs"
import { checkedManifest } from "../adapters/common.mjs"
import { pin } from "../adapters/wire.mjs"
import { identityOf } from "./connect.mjs"
import { slotToPosix } from "../service/identity.ts"
import { serializeData } from "@meshsdk/core"

const hashRE = /^[a-f0-9]{64}$/
const drawRE = /^[a-f0-9]{48}$/
class ArchiveError extends Error {
  constructor(stage = "archive-read") {
    super("Unverified SealDraw archive")
    this.archiveStage=stage
  }
}
const fail = stage => { throw new ArchiveError(stage) }
const check = (b, stage) => { if (!b) fail(stage) }
const spentInput = x => x.reference !== true && x.collateral !== true
const ada = (x, address, amount) => x && x.address === address && x.amount?.length === 1 &&
  x.amount[0].unit === "lovelace" && x.amount[0].quantity === amount.toString()
const has = (x, unit) => x.amount?.filter(a=>a.unit===unit).length === 1 &&
  x.amount.some(a=>a.unit===unit && a.quantity==="1")
const at = (xs, i) => { const f = xs.filter(x=>x.output_index===i); check(f.length===1,"output-index"); return f[0] }
const idOf = (x) => x.tx_hash
/** Blockfrost's 404 ("The requested component has not been found."), as the provider wrapper reports it. */
const notFound = (e) => Number(e?.status)===404 || /"status_code":\s*404[,}]/.test(String(e?.message ?? ""))
const terms = (t) => serializeData(potData(t,{kind:"open"},true))
const sameTerms = (a,b) => terms(a) === terms(b)

export function createArchiveReader({provider, manifest, clock = {nowMs:Date.now}}) {
  const {ctx,drawAddress} = checkedManifest(manifest)
  const net = ctx.network
  const PINNED = identityOf(net.name)
  check(manifest.magic===net.magic && manifest.manifestDigest===pin(manifest))
  // Nothing of this release can be older than its first setup transaction.
  const heights = (manifest.confirmations ?? []).filter(c=>!c.existing).map(c=>c.height)
  const start = heights.length ? Math.min(...heights) : PINNED.block.height
  check(Number.isSafeInteger(start) && start>0)
  const bech = a => toBech32(a, net)
  let last, inFlight

  async function pinnedTip() {
    const [g,b,t] = await Promise.all([provider.get("genesis"),provider.get("blocks/"+PINNED.block.height),provider.get("blocks/latest")])
    check(Number(g.network_magic)===PINNED.magic && Number(g.system_start)===PINNED.systemStart &&
      b.height===PINNED.block.height && b.hash===PINNED.block.hash && hashRE.test(t.hash) &&
      Number.isSafeInteger(t.height) && t.height>=b.height && Number.isSafeInteger(t.slot) &&
      Number(slotToPosix(BigInt(t.slot), net.name))===t.time &&
      t.time*1000<=clock.nowMs()+2000 && clock.nowMs()-t.time*1000<=90_000,"pinned-tip")
    return t
  }

  function pot(o, drawId, unit) {
    check(o?.address===drawAddress && has(o,unit),"pot-output")
    const d = decodeDatum("pot",o.inline_datum)
    check(d?.terms.drawId===drawId && d.terms.preset===Number(PRESET.id),"pot-datum")
    return d
  }

  async function tx(hash, tip) {
    check(hashRE.test(hash))
    const [info,io] = await Promise.all([provider.get("txs/"+hash),provider.get("txs/"+hash+"/utxos")])
    check(info?.hash===hash && info.valid_contract===true && hashRE.test(info.block) &&
      Number.isSafeInteger(info.block_height) && info.block_height>=start &&
      info.block_height<=tip.height-2 && Number.isSafeInteger(info.slot) &&
      Number(slotToPosix(BigInt(info.slot), net.name))===info.block_time &&
      io?.hash===hash && Array.isArray(io.inputs) && Array.isArray(io.outputs),"transaction-shape")
    const block = await provider.get("blocks/"+info.block_height)
    check(block.hash===info.block && block.height===info.block_height && block.slot===info.slot,"transaction-block")
    return { ...io, info }
  }

  async function entry(unit, tip) {
    const drawId = unit.slice(56)
    const history = await provider.get("assets/"+unit+"/history?count=10&page=1&order=asc")
    check(Array.isArray(history) && history.length===2,"mint-burn-history")
    const mint = history.find(h=>h.action==="minted"), burn = history.find(h=>h.action==="burned")
    // Demeter uses signed decimal amounts: only +1 mint and -1 burn are admissible.
    check(mint?.amount==="1" && burn?.amount==="-1" && hashRE.test(mint.tx_hash) &&
      hashRE.test(burn.tx_hash) && mint.tx_hash!==burn.tx_hash,"mint-burn-history")
    const [first,done] = await Promise.all([tx(mint.tx_hash,tip),tx(burn.tx_hash,tip)])
    const initial = first.outputs.filter(o=>has(o,unit))
    check(initial.length===1 && !first.inputs.filter(spentInput).some(x=>has(x,unit)),"mint-pot")
    const initialPot = pot(initial[0],drawId,unit)
    check(initialPot.nodeLive && initialPot.status.kind==="open","mint-pot")

    check(!done.outputs.some(o=>has(o,unit)) && first.info.slot<=done.info.slot,"reclaim-pot")
    const inputs = done.inputs.filter(x=>spentInput(x) && has(x,unit))
    check(inputs.length===1 && inputs[0].address===drawAddress && hashRE.test(idOf(inputs[0])) &&
      Number.isSafeInteger(inputs[0].output_index),"reclaim-pot")
    const prior = await tx(idOf(inputs[0]),tip)
    const old = at(prior.outputs,inputs[0].output_index)
    const closed = pot(old,drawId,unit), t = closed.terms
    check(!closed.nodeLive && sameTerms(t,initialPot.terms) && old.consumed_by_tx===burn.tx_hash &&
      first.info.slot<=prior.info.slot && prior.info.slot<=done.info.slot,"reclaim-link")
    const creator = bech(t.creator)
    const reclaimed = closed.status.kind==="claimed" ? t.potDeposit : t.potDeposit+t.seed
    check(ada(at(done.outputs,0),creator,reclaimed),"reclaim-reserve")
    const parentPots = prior.inputs.filter(x=>spentInput(x) && has(x,unit))
    check(parentPots.length===1 && parentPots[0].address===drawAddress && hashRE.test(idOf(parentPots[0])),"result-parent")
    const parent = await tx(idOf(parentPots[0]),tip)
    const parentOutput = at(parent.outputs,parentPots[0].output_index)
    const before = pot(parentOutput,drawId,unit)
    check(sameTerms(before.terms,t) && parentOutput.consumed_by_tx===prior.hash && parent.info.slot<=prior.info.slot,"result-parent")
    const result = {id:drawId,deploymentId:manifest.id,reclaimedTxHash:done.hash,resultTxHash:prior.hash,
      confirmedAt:new Date(prior.info.block_time*1000).toISOString(),priceLovelace:String(t.price)}

    if (closed.status.kind==="claimed") {
      check(before.status.kind==="settled" && !before.nodeLive && before.status.total===closed.status.total &&
        Number.isSafeInteger(before.status.total) && before.status.total>0 && BigInt(before.status.total)<=t.maxIssued &&
        Number.isSafeInteger(before.status.winner) && before.status.winner>=0 && before.status.winner<before.status.total,"claim-order")
      const winner = before.status.winner, issued = before.status.total
      const recipient = bech(closed.status.holder)
      const receipt = ctx.policy+receiptName(drawId,winner)
      const amount = prizeAt(t.price, issued)
      check(prior.inputs.filter(x=>spentInput(x) && x.address===recipient && has(x,receipt)).length===1 &&
        !prior.outputs.some(x=>has(x,receipt)) && ada(at(prior.outputs,1),recipient,amount),"claim-payment")
      return {...result,outcome:"claimed",issued,winner,amountLovelace:String(amount)}
    }
    check(closed.status.kind==="open" && before.status.kind==="open" && before.nodeLive &&
      BigInt(prior.info.block_time)*1000n>=t.refundAt,"refund-order")
    const nodeUnit = ctx.policy+nodeName(drawId)
    const nodes = prior.inputs.filter(x=>spentInput(x) && has(x,nodeUnit))
    check(nodes.length===1 && nodes[0].address===drawAddress && !prior.outputs.some(x=>has(x,nodeUnit)) &&
      ada(at(prior.outputs,1),creator,t.nodeDeposit),"refund-node-close")
    const nodeTx = idOf(nodes[0])===parent.hash ? parent : await tx(idOf(nodes[0]),tip)
    const nodeOutput=at(nodeTx.outputs,nodes[0].output_index)
    const node=decodeDatum("node",nodeOutput.inline_datum)
    check(has(nodeOutput,nodeUnit) && nodeOutput.address===drawAddress && nodeOutput.consumed_by_tx===prior.hash &&
      node && sameTerms(node.terms,t) && Number.isSafeInteger(node.sold) && node.sold>=0 &&
      BigInt(node.sold)<=t.maxIssued && node.refunded===node.sold,"refund-node-datum")
    return {...result,outcome:node.sold ? "refunded" : "closed-empty",issued:node.sold,
      amountLovelace:String(BigInt(node.sold)*t.price)}
  }

  async function discover(tip) {
    const units = [], seen = new Set()
    for (let page=1;page<=8;page++) {
      // A policy that has never minted (a new release with no draws yet) is a
      // provider 404 on the first page: that is an authoritative empty list.
      // Any other failure, or a 404 on a later page, stays an error.
      const rows = await provider.get("assets/policy/"+ctx.policy+"?count=100&page="+page+"&order=asc")
        .catch(e => { if (page===1 && notFound(e)) return []; throw e })
      check(Array.isArray(rows) && rows.length<=100,"policy-page")
      for (const r of rows) {
        check(typeof r?.asset==="string" && r.asset.startsWith(ctx.policy) &&
          /^(?:[a-f0-9]{2}){28,60}$/.test(r.asset) && /^[0-9]+$/.test(r.quantity) && !seen.has(r.asset),"policy-entry")
        seen.add(r.asset)
        if (r.quantity==="0" && drawRE.test(r.asset.slice(56))) units.push(r.asset)
      }
      if (rows.length<100) {
        const items=[]
        // A stale or partial read is an error, not an authoritative empty list.
        for (let i=0;i<units.length;i+=4) items.push(...await Promise.all(units.slice(i,i+4).map(u=>entry(u,tip))))
        return items.sort((a,b)=>b.confirmedAt.localeCompare(a.confirmedAt) || a.id.localeCompare(b.id))
      }
    }
    fail()
  }

  return {
    async listResults({deploymentId, cursor, limit=25}) {
      check(deploymentId===manifest.id && Number.isSafeInteger(limit) && limit>=1 && limit<=25 &&
        (cursor===undefined || /^[1-9][0-9]{0,3}$/.test(cursor)))
      try {
        if (!last || last.expires<=clock.nowMs()) {
          inFlight ??= (async()=>{
            const tip=await pinnedTip(), items=await discover(tip)
            last={expires:clock.nowMs()+15000,tip,items}
          })().finally(()=>{inFlight=null})
          await inFlight
        }
        const start=Number(cursor ?? 0)
        return {items:last.items.slice(start,start+limit),nextCursor:start+limit<last.items.length ? String(start+limit) : null,
          tip:{slot:String(last.tip.slot),hash:last.tip.hash,observedAt:new Date(last.expires-15000).toISOString()}}
      } catch (e) {
        // Preserve only our predefined stages; never propagate provider text.
        if (e instanceof ArchiveError) throw e
        fail("archive-read")
      }
    },
  }
}
