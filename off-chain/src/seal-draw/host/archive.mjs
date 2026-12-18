// Read-only results of finished draws of the pinned SealDraw release, on the
// network its deployment record names. Never used for transaction
// construction, authorization, signing, or submission.
import { PRESET, nodeName, receiptIndex, potData, prizeAt } from "../chain/abi.mjs"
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
const terms = (t) => serializeData(potData(t,{kind:"open"},null,0))
/** Pot transactions walked back from a reclaim: a full tree has 1,023 shards, swept or closed at least one per transaction. */
const MAX_POT_STEPS = 1_100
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
    check(initialPot.status.kind==="open" && initialPot.nodes===null && initialPot.closed===0,"mint-pot")

    check(!done.outputs.some(o=>has(o,unit)) && first.info.slot<=done.info.slot,"reclaim-pot")
    const potIn = x => {
      const ins = x.inputs.filter(i=>spentInput(i) && has(i,unit))
      check(ins.length===1 && ins[0].address===drawAddress && hashRE.test(idOf(ins[0])) && Number.isSafeInteger(ins[0].output_index),"pot-link")
      return ins[0]
    }
    /** The pot a transaction spent, with the transaction that made it. */
    const previous = async (x) => {
      const i = potIn(x)
      const from = await tx(idOf(i),tip)
      const out = at(from.outputs,i.output_index)
      check(out.consumed_by_tx===x.hash && from.info.slot<=x.info.slot,"pot-link")
      return { from, out, datum: pot(out,drawId,unit) }
    }
    const last = await previous(done)
    const prior = last.from, closed = last.datum, t = closed.terms
    check(sameTerms(t,initialPot.terms) && first.info.slot<=prior.info.slot && closed.nodes!==null && closed.closed===closed.nodes,"reclaim-link")
    const creator = bech(t.creator)
    const reclaimed = closed.status.kind==="claimed" ? t.potDeposit : t.potDeposit+t.seed
    check(ada(at(done.outputs,0),creator,reclaimed),"reclaim-reserve")
    const splits = (closed.nodes - 1) / 2
    check(Number.isSafeInteger(splits) && splits>=0,"node-count")
    const result = {id:drawId,deploymentId:manifest.id,reclaimedTxHash:done.hash,resultTxHash:prior.hash,
      confirmedAt:new Date(prior.info.block_time*1000).toISOString(),priceLovelace:String(t.price),shards:closed.nodes}

    // Walk the pot back to the transaction that decided the draw: the claim
    // (settled -> claimed) or the count (nodes recorded on the refund path).
    let cur = last
    for (let step=0;;step++) {
      check(step<MAX_POT_STEPS,"pot-history")
      const back = await previous(cur.from)
      check(sameTerms(back.datum.terms,t),"pot-history")
      if (closed.status.kind==="claimed" && back.datum.status.kind==="settled") {
        const claimTx = cur.from, before = back.datum
        check(cur.datum.status.kind==="claimed" && before.status.total===closed.status.total && before.nodes===closed.nodes &&
          Number.isSafeInteger(before.status.total) && before.status.total>0 &&
          Number.isSafeInteger(before.status.winner) && before.status.winner>=0 && before.status.winner<before.status.total,"claim-order")
        const winner = before.status.winner, issued = before.status.total
        const recipient = bech(closed.status.holder)
        // The claim burns the winning receipt from the recipient's input.
        const burned = claimTx.inputs.filter(x=>spentInput(x) && x.address===recipient)
          .flatMap(x=>x.amount.map(a=>a.unit)).filter(u=>u.startsWith(ctx.policy+drawId) && u.length===120)
        check(burned.length===1 && receiptIndex(drawId,burned[0].slice(56))!==null && !claimTx.outputs.some(x=>has(x,burned[0])) &&
          ada(at(claimTx.outputs,1),recipient,t.seed),"claim-payment")
        const amount = prizeAt(t.price, issued, splits)
        return {...result,resultTxHash:claimTx.hash,confirmedAt:new Date(claimTx.info.block_time*1000).toISOString(),
          outcome:"claimed",issued,winner,amountLovelace:String(amount)}
      }
      if (closed.status.kind==="open" && back.datum.nodes===null) {
        // The count read the frozen node 1: its tickets are the draw's.
        const countTx = cur.from
        check(back.datum.status.kind==="open" && cur.datum.nodes===closed.nodes &&
          BigInt(countTx.info.block_time)*1000n>=t.refundAt,"refund-order")
        const rootUnit = ctx.policy+nodeName(drawId,1)
        const refs = countTx.inputs.filter(x=>x.reference===true && has(x,rootUnit))
        check(refs.length===1 && refs[0].address===drawAddress,"refund-root")
        const rootTx = await tx(idOf(refs[0]),tip)
        const root = decodeDatum("node",at(rootTx.outputs,refs[0].output_index).inline_datum)
        check(root && root.h===1 && root.frozen && sameTerms(root.terms,t) && root.frozen.nodes===closed.nodes,"refund-root")
        const issued = root.sold + root.frozen.left + root.frozen.right
        check(Number.isSafeInteger(issued) && issued>=0,"refund-root")
        return {...result,resultTxHash:countTx.hash,confirmedAt:new Date(countTx.info.block_time*1000).toISOString(),
          outcome:issued ? "refunded" : "closed-empty",issued,amountLovelace:String(BigInt(issued)*t.price-BigInt(splits)*1_000_000n)}
      }
      cur = back
    }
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
