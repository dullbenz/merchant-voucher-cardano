import { expect, it } from "vitest"
import { serializeData } from "@meshsdk/core"
// @ts-expect-error Informal JavaScript API shared with local preview.
import { createArchiveReader } from "./archive.mjs"
import { IDENTITIES } from "./connect.mjs"
import { NETWORKS,nodeData,nodeName,potData,termsFor,receiptName } from "../chain/abi.mjs"
import { toBech32 as bech32 } from "../chain/decode.mjs"
import { pin } from "../adapters/wire.mjs"
import { slotToPosix } from "../service/identity.js"
// @ts-expect-error Informal JavaScript test helper.
import { manifest } from "../worker/world.test-helper.mjs"

const PINNED=IDENTITIES.preprod
const toBech32=(a:any)=>bech32(a,NETWORKS.preprod)
const policy="ad".repeat(28), factory="dd".repeat(28), block="bc".repeat(32)
const creator={key:"ab".repeat(28),stake:null}, buyer={key:"ec".repeat(28),stake:null}
const hash=(n:number)=>n.toString(16).padStart(64,"0")
const time=(slot:number)=>Number(slotToPosix(BigInt(slot),"preprod"))
const book: any = manifest({drawPolicy:policy,factoryHash:factory,verifierHash:"ee".repeat(28)},
  {drawReferenceRef:{txHash:hash(50),outputIndex:0},verifierReferenceRef:{txHash:hash(50),outputIndex:1},
   confirmations:[{height:5_800_000}]})
book.manifestDigest=pin(book)
const tipSlot=11_073_600, tipHeight=5_900_010, slot=tipSlot-3
const pays=(who:any, amount:number,idx:number)=>({address:toBech32(who),output_index:idx,amount:[{unit:"lovelace",quantity:String(amount)}]})

function setup(outcomes=("claimed refunded closed-empty".split(" "))) {
  const map=new Map<string,any>([
    ["genesis",{network_magic:1,system_start:PINNED.systemStart}],
    ["blocks/"+PINNED.block.height,{height:PINNED.block.height,hash:PINNED.block.hash}],
    ["blocks/latest",{slot:tipSlot,height:tipHeight,hash:hash(100),time:time(tipSlot)}],
    ["blocks/"+(tipHeight-3),{slot,height:tipHeight-3,hash:block}],
  ])
  const pots:any[]=[]
  const byKind:Record<string,any>={}
  const put=(n:string,inputs:any[],outputs:any[])=>{
    map.set("txs/"+n,{hash:n,valid_contract:true,block,block_height:tipHeight-3,slot,block_time:time(slot)})
    map.set("txs/"+n+"/utxos",{hash:n,inputs,outputs})
  }
  outcomes.forEach((k,i)=>{
    const id=i.toString(16).padStart(48,"0"), unit=policy+id, n=i*16
    // Refunds open seven days after the seal: the close lies far enough back for the count to be valid.
    const close=BigInt(time(slot))*1000n-700_000_000n
    const t=termsFor(id,creator,{price:10_000_000n,opens:close-3_600_000n,close,maxIssued:10},book.timing)
    const pot=(data:any,next:string|null)=>({address:toBech32({script:policy}),output_index:0,amount:[{unit,quantity:"1"}],
      inline_datum:serializeData(data),consumed_by_tx:next})
    const use=(o:any,h:string)=>({...o,tx_hash:h})
    const mint=hash(n+1), burn=hash(n+2)
    const initial=pot(potData(t,{kind:"open"},null,0),null)
    const claimed=k==="claimed", issued=k==="closed-empty"?0:claimed?3:2
    if (claimed) {
      const settle=hash(n+3), claim=hash(n+4), sweep=hash(n+5)
      byKind[k]={id,mint,burn,settle,claim,sweep}
      initial.consumed_by_tx=settle
      const settled=pot(potData(t,{kind:"settled",winner:2,total:issued,root:hash(90),y:"00"},1,0),claim)
      const won=pot(potData(t,{kind:"claimed",holder:buyer,total:issued},1,0),sweep)
      const swept=pot(potData(t,{kind:"claimed",holder:buyer,total:issued},1,1),burn)
      const receipt={address:toBech32(buyer),output_index:0,amount:[{unit:"lovelace",quantity:"1500000"},{unit:policy+receiptName(id,1,2),quantity:"1"}]}
      put(mint,[],[initial])
      put(settle,[use(initial,mint)],[settled])
      put(claim,[use(settled,settle),use(receipt,hash(n+9))],[won,pays(buyer,3_000_000,1)])
      put(sweep,[use(won,claim)],[swept,pays(buyer,30_000_000,1),pays(creator,3_000_000,2)])
      put(burn,[use(swept,sweep)],[pays(creator,8_000_000,0)])
    } else {
      const count=hash(n+3), shut=hash(n+4), rootTx=hash(n+5)
      byKind[k]={id,mint,burn,count,close:shut,rootTx}
      initial.consumed_by_tx=count
      const counted=pot(potData(t,{kind:"open"},1,0),shut)
      const done=pot(potData(t,{kind:"open"},1,1),burn)
      const root={address:toBech32({script:policy}),output_index:0,amount:[{unit:policy+nodeName(id,1),quantity:"1"}],
        inline_datum:serializeData(nodeData(t,{h:1,sold:issued,refunded:issued,held:0n,acc:hash(90),contributions:0,funder:null,split:null,
          frozen:{digest:hash(91),left:0,right:0,nodes:1}})),consumed_by_tx:shut}
      put(mint,[],[initial])
      put(rootTx,[],[root])
      put(count,[use(initial,mint),{...use(root,rootTx),reference:true}],[counted])
      put(shut,[use(counted,count),use(root,rootTx)],[done,pays(creator,3_000_000,1)])
      put(burn,[use(done,shut)],[pays(creator,11_000_000,0)])
    }
    map.set("assets/"+unit+"/history?count=10&page=1&order=asc",[
      {tx_hash:mint,action:"minted",amount:"1"},{tx_hash:burn,action:"burned",amount:"-1"},
    ])
    pots.push({asset:unit,quantity:"0"})
  })
  map.set("assets/policy/"+policy+"?count=100&page=1&order=asc",pots)
  const provider = { get:async (p:string)=>{if (!map.has(p)) throw Error("Secret provider error"); return map.get(p)} }
  const clock={nowMs:()=>time(tipSlot)*1000+300}
  return {map,byKind,provider,clock,archive:createArchiveReader({provider,manifest:book,clock})}
}

it("authenticates burned pot history and distinguishes a claim, refunds, and an empty close",async()=>{
  const {archive,byKind}=setup()
  const {items,nextCursor,tip}=await archive.listResults({deploymentId:book.id,limit:2})
  expect(nextCursor).toBe("2")
  expect(tip.slot).toBe(String(tipSlot))
  expect(items).toEqual([
    expect.objectContaining({id:byKind.claimed.id,outcome:"claimed",winner:2,issued:3,shards:1,amountLovelace:"33000000",priceLovelace:"10000000",reclaimedTxHash:byKind.claimed.burn,resultTxHash:byKind.claimed.claim}),
    expect.objectContaining({id:byKind.refunded.id,outcome:"refunded",issued:2,shards:1,amountLovelace:"20000000",priceLovelace:"10000000",resultTxHash:byKind.refunded.count}),
  ])
  expect(items[1]).not.toHaveProperty("winner")
  expect((await archive.listResults({deploymentId:book.id,cursor:nextCursor})).items).toEqual([
    expect.objectContaining({outcome:"closed-empty",issued:0,amountLovelace:"0"}),
  ])
})
it("does not invent a refund or claim from an invalid, orphaned, or tampered graph",async()=>{
  for (const fault of ["wrong-payout","invalid-reclaim","unspent","bad-node","no-root","short-history","wrong-burn-sign","mislinked-pot"]) {
    const {archive,map,byKind}=setup()
    const claim=byKind.claimed, refund=byKind.refunded
    if (fault==="wrong-payout") map.get("txs/"+claim.claim+"/utxos").outputs[1].amount[0].quantity="2000000"
    if (fault==="invalid-reclaim") map.get("txs/"+claim.burn).valid_contract=false
    if (fault==="unspent") map.get("txs/"+claim.claim+"/utxos").outputs[0].consumed_by_tx=null
    if (fault==="bad-node") map.get("txs/"+refund.rootTx+"/utxos").outputs[0].inline_datum="00"
    if (fault==="no-root") map.get("txs/"+refund.count+"/utxos").inputs.pop()
    if (fault==="short-history") map.delete("assets/"+policy+refund.id+"/history?count=10&page=1&order=asc")
    if (fault==="wrong-burn-sign") map.get("assets/"+policy+refund.id+"/history?count=10&page=1&order=asc")[1].amount="1"
    if (fault==="mislinked-pot") map.get("txs/"+claim.claim+"/utxos").inputs[0].tx_hash=refund.count
    await expect(archive.listResults({deploymentId:book.id})).rejects.toThrow(/^Unverified SealDraw archive$/)
  }
})
it("rejects the wrong deployment, stale/wrong network, and invalid query",async()=>{
  const {archive,provider,clock,map}=setup()
  expect(()=>createArchiveReader({provider,manifest:{...book,manifestDigest:hash(1)},clock})).toThrow()
  expect(()=>createArchiveReader({provider,manifest:{...book,magic:764824073},clock})).toThrow()
  await expect(archive.listResults({deploymentId:"foreign"})).rejects.toThrow()
  await expect(archive.listResults({deploymentId:book.id,cursor:"123abc"})).rejects.toThrow()
  map.get("blocks/latest").time-=120
  await expect(archive.listResults({deploymentId:book.id})).rejects.toThrow()
})
it("refuses a transaction older than the release's first setup transaction",async()=>{
  const {map,provider,clock}=setup()
  const old=createArchiveReader({provider,manifest:{...book,confirmations:[{height:tipHeight}]},clock})
  void map
  await expect(old.listResults({deploymentId:book.id})).rejects.toThrow(/^Unverified SealDraw archive$/)
})

it("reads a release whose policy has never minted as no results, and only that 404 as empty",async()=>{
  const {archive,map,provider,clock}=setup()
  const key="assets/policy/"+policy+"?count=100&page=1&order=asc"
  // What the provider wrapper throws for Blockfrost's 404 on an unused policy.
  const notFound=()=>Object.assign(Error(JSON.stringify({data:{status_code:404,error:"Not Found",message:"The requested component has not been found."}})),{transient:false})
  const get=(fail:()=>Error)=>async(p:string)=>{ if (p===key) throw fail(); return provider.get(p) }
  const empty=createArchiveReader({provider:{get:get(notFound)},manifest:book,clock})
  expect((await empty.listResults({deploymentId:book.id})).items).toEqual([])
  expect((await empty.listResults({deploymentId:book.id})).nextCursor).toBeNull()
  // Any other provider failure is still an error, never an empty archive.
  for (const fail of [()=>Error("Secret provider error"),()=>Object.assign(Error("x"),{status:500}),
    ()=>Error(JSON.stringify({data:{status_code:403,error:"Forbidden"}}))]) {
    const r=createArchiveReader({provider:{get:get(fail)},manifest:book,clock})
    await expect(r.listResults({deploymentId:book.id})).rejects.toThrow()
  }
  // A 404 on a later page is not an empty archive either.
  map.set(key,Array.from({length:100},(_,i)=>({asset:policy+"ff"+i.toString(16).padStart(4,"0"),quantity:"1"})))
  const later=createArchiveReader({provider:{get:async(p:string)=>{ if (p.includes("page=2")) throw notFound(); return provider.get(p) }},manifest:book,clock})
  await expect(later.listResults({deploymentId:book.id})).rejects.toThrow()
  void archive
})
