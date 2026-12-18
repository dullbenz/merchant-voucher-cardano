// Builds a public-chain event index once and filters it only after the service
// verifies a wallet binding. Historical rows can never authorize spending.
import { FACTORY_TOKEN_HEX, nodeName, orderLovelace, receiptIndex } from "../chain/abi.mjs"
import { refundOf } from "../chain/plans.mjs"
import { decodeDatum, toBech32 } from "../chain/decode.mjs"
import { addressHex, checkedManifest } from "../adapters/common.mjs"

const hash = /^[a-f0-9]{64}$/
const draw = /^[a-f0-9]{48}$/
const regular = o => o.reference !== true && o.collateral !== true
const unitOf = (o, unit) => o?.amount?.some(a=>a.unit===unit && a.quantity==="1")
const ada = (o,address,amount) => o?.address===address && o.amount?.length===1 &&
  o.amount[0].unit==="lovelace" && o.amount[0].quantity===String(amount)
const exactIndex = (output,index) => output.find(o=>o.output_index===index)
const keyAddress = a => /^[a-f0-9]{56}$/.test(a?.key) &&
  (a.stake === null || /^[a-f0-9]{56}$/.test(a.stake))
export function walletEvents({tx,info,ctx,drawAddress}) {
  const bech = a => keyAddress(a) ? toBech32(a, ctx.network) : null
  if (info.valid_contract!==true || !hash.test(info.hash) || tx.hash!==info.hash ||
      !Number.isSafeInteger(info.block_time) || !Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) return []
  const input=tx.inputs.filter(regular), output=tx.outputs.filter(regular)
  const result=[]
  const emit=(kind,drawId,address,details={})=>{
    if (!address || !draw.test(drawId)) return
    try {
      result.push({addressHex:addressHex(address), row:{
        kind,drawId,txHash:info.hash,confirmedAt:new Date(info.block_time*1000).toISOString(),...details,
      }})
    } catch { /* Unsupported addresses have no role in the preview. */ }
  }
  const pot = o => {
    if (o.address!==drawAddress) return null
    const d=decodeDatum("pot",o.inline_datum), id=d?.terms.drawId
    return d && draw.test(id) && unitOf(o,ctx.policy+id) ? d : null
  }
  const node = o => {
    if (o.address!==drawAddress) return null
    const d=decodeDatum("node",o.inline_datum), id=d?.terms.drawId
    return d && draw.test(id) && unitOf(o,ctx.policy+nodeName(id,d.h)) ? d : null
  }
  // An order is ADA only at the draw address; its value is its draw's price plus the receipt ADA.
  const spentOrders=input.filter(o=>o.address===drawAddress && o.amount?.length===1 && o.amount[0].unit==="lovelace")
    .map(o=>({o,d:decodeDatum("order",o.inline_datum)}))
    .filter(({o,d})=>d && draw.test(d.drawId) && keyAddress(d.owner) && keyAddress(d.holder) &&
      hash.test(o.tx_hash) && Number.isSafeInteger(o.output_index))
  // A splitting fill also creates two child nodes: follow the spent node's own h.
  const priorNode=input.map(node).find(Boolean)
  const nextNode=output.map(node).find(n=>n && (!priorNode || n.h===priorNode.h))
  const paid=exactIndex(output,1)
  for (const {o,d} of spentOrders) {
    const orderRef=o.tx_hash+"#"+o.output_index
    const receipt=paid?.amount?.find(a=>a.unit.startsWith(ctx.policy+d.drawId) && a.quantity==="1")
    const at=receipt ? receiptIndex(d.drawId,receipt.unit.slice(56)) : null
    if (spentOrders.length===1 && at!==null && at.i>=0 &&
        priorNode?.terms.drawId===d.drawId && nextNode?.terms.drawId===d.drawId && at.h===priorNode.h &&
        at.i<Number(priorNode.terms.maxIssued) && ada(o,drawAddress,orderLovelace(priorNode.terms.price)) &&
        at.i===priorNode.sold && nextNode.sold===at.i+1 && paid.address===bech(d.holder)) {
      emit("order-filled",d.drawId,bech(d.owner),{orderRef,ticket:at.i,node:at.h})
      emit("receipt-issued",d.drawId,paid.address,{ticket:at.i,node:at.h})
    } else if (!priorNode && ada(exactIndex(output,0),bech(d.owner),o.amount[0].quantity)) {
      emit("order-cancelled",d.drawId,bech(d.owner),{orderRef})
    }
  }
  const priorPot=input.map(pot).find(Boolean), nextPot=output.map(pot).find(Boolean)
  // Create reads the factory as a reference input; it never spends it.
  if (nextPot && !priorPot && nextPot.status.kind==="open" && nextPot.nodes===null && nextPot.closed===0 &&
      tx.inputs.some(o=>o.reference===true && unitOf(o,ctx.factory+FACTORY_TOKEN_HEX))) {
    emit("draw-created",nextPot.terms.drawId,bech(nextPot.terms.creator))
  }
  if (priorPot && priorPot.nodes!==null && priorPot.closed===priorPot.nodes && !output.some(o=>unitOf(o,ctx.policy+priorPot.terms.drawId)) &&
      priorPot.status.kind!=="settled" && ada(exactIndex(output,0),bech(priorPot.terms.creator),
        priorPot.terms.potDeposit + (priorPot.status.kind==="claimed"?0n:priorPot.terms.seed))) {
    emit("draw-reclaimed",priorPot.terms.drawId,bech(priorPot.terms.creator))
  }
  for (const spent of input) for (const a of spent.amount??[]) {
    if (!a.unit.startsWith(ctx.policy) || a.quantity!=="1" || output.some(o=>unitOf(o,a.unit))) continue
    const asset=a.unit.slice(56), id=asset.slice(0,48), at=receiptIndex(id,asset)
    if (at===null || at.i<0) continue
    // The contract admits a claim only for the winning receipt; it pays the seed.
    if (priorPot?.terms.drawId===id && priorPot.status.kind==="settled" &&
        nextPot?.terms.drawId===id && nextPot.status.kind==="claimed" &&
        ada(paid,spent.address,priorPot.terms.seed)) {
      emit("receipt-claimed",id,spent.address,{ticket:priorPot.status.winner,node:at.h,index:at.i})
    } else if (priorNode?.terms.drawId===id && nextNode?.terms.drawId===id && at.h===priorNode.h &&
        at.i<priorNode.sold && nextNode.refunded===priorNode.refunded+1) {
      const amount=refundOf(priorNode,at.i)
      if (amount===0n || ada(paid,spent.address,amount)) emit("receipt-refunded",id,spent.address,{ticket:at.i,node:at.h})
    }
  }
  return result
}

export function createWalletHistory({provider,manifest,now=Date.now}) {
  const {ctx,drawAddress}=checkedManifest(manifest)
  // Nothing of this release is older than its first setup transaction.
  const start=Math.min(...(manifest.confirmations ?? []).filter(c=>!c.existing).map(c=>c.height))
  if (!Number.isSafeInteger(start) || start<=0) throw Error("Wallet history requires a confirmed deployment.")
  let saved, pending, retryAt=0
  const evidence=new Map()
  async function scan() {
    const tip=await provider.get("blocks/latest")
    if (!Number.isSafeInteger(tip?.height)) throw Error("History tip unavailable")
    const all=[]
    let complete=false
    const seen=new Set()
    // Bound the total work; report incomplete results beyond it.
    for (let page=1;page<=8;page++) {
      const rows=await provider.get("addresses/"+drawAddress+"/transactions?from="+start+"&count=100&page="+page+"&order=desc")
      if (!Array.isArray(rows) || rows.length>100) throw Error("History page unavailable")
      for (const row of rows) {
        if (!hash.test(row.tx_hash) || !Number.isSafeInteger(row.block_height) || seen.has(row.tx_hash))
          throw Error("History page was inconsistent")
        seen.add(row.tx_hash)
        if (row.block_height>=start && row.block_height<=tip.height-2) all.push(row)
      }
      if (rows.length<100) { complete=true; break }
    }
    async function get(row) {
      const old=evidence.get(row.tx_hash)
      if (old && old.height===row.block_height) return old.events
      const [tx,info]=await Promise.all([provider.get("txs/"+row.tx_hash+"/utxos"),provider.get("txs/"+row.tx_hash)])
      if (!tx || info?.hash!==row.tx_hash || info.block_height!==row.block_height || !hash.test(info.block))
        throw Error("History transaction unavailable")
      const events=walletEvents({tx,info,ctx,drawAddress})
      if (events.length) {
        const block=await provider.get("blocks/"+row.block_height)
        if (block?.hash!==info.block || block.height!==row.block_height) throw Error("History block changed")
      }
      if (tip.height-row.block_height>=15 && evidence.size<800) evidence.set(row.tx_hash,{height:row.block_height,events})
      return events
    }
    const events=[]
    for(let i=0;i<all.length;i+=6) events.push(...(await Promise.all(all.slice(i,i+6).map(get))).flat())
    saved={events,state:complete?"ready":"partial", expires:now()+45_000}
  }
  return async addressesHex => {
    if (!pending && (!saved || now()>=saved.expires) && now()>=retryAt) {
      pending=scan().catch(()=>{retryAt=now()+15_000}).finally(()=>{pending=null})
    }
    const keySet=new Set(addressesHex)
    const rows=(saved?.events??[]).filter(x=>keySet.has(x.addressHex)).map(x=>x.row)
    const unique=new Map(rows.map(x=>[[x.kind,x.drawId,x.txHash,x.orderRef,x.ticket].join(":"),x]))
    const state=pending ? (saved?"partial":"loading") : now()<retryAt ? (saved?"partial":"unavailable") : saved?.state??"loading"
    return {state, rows:[...unique.values()].sort((a,b)=>b.confirmedAt.localeCompare(a.confirmedAt)).slice(0,100)}
  }
}
