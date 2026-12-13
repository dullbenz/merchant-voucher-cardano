import { test } from "node:test"
import assert from "node:assert/strict"
import { pin, approved, inspectLedger, choose, perform, polling, reconcile, confirmedOrder } from "./judge-worker.mjs"
import { workerFunding } from "./runtime.mjs"
import { resolveTxHash, Transaction } from "@meshsdk/core-cst"
import { authorizeFundedStep, guardedExecutor } from "./worker-canary.mjs"
import { scripts, world, manifest, ref, T0, tracking, meshBuilder, fakeEvaluate } from "../adapters/world.test-helper.mjs"
import { createChainReader } from "../adapters/chain-reader.mjs"
import { toBech32 } from "../chain/decode.mjs"
import { FACTORY_TOKEN_HEX } from "../chain/abi.mjs"
import * as P from "../chain/plans.mjs"

const worker = {key:"e1".repeat(28),stake:null}
const buyer = {key:"b1".repeat(28),stake:null}
const issuer = {key:"c1".repeat(28),stake:null}
const address = toBech32(worker)
const env = { VITE_SEALDRAW_MANIFEST_SHA256:pin }
test("default observer never takes a signer, active and contribution approvals are separate",() => {
  assert.deepEqual(approved(env),{active:false,seal:false})
  assert.throws(()=>approved({...env,SD_WORKER_MNEMONIC_FILE:"dummy"}))
  assert.throws(()=>approved({...env,VITE_SEALDRAW_MANIFEST_SHA256:"ef".repeat(32)}))
  assert.throws(()=>approved(env,"run"))
  const e={...env,SD_WORKER_MNEMONIC_FILE:"dummy",SD_APPROVE_SCHEDULE:pin+":confirmed-inputs-v1"}
  assert.throws(()=>approved({...e,SD_APPROVE_SCHEDULE:pin+":52:48000000"},"run"))
  assert.deepEqual(approved(e,"run"),{active:true,seal:false})
  assert.throws(()=>approved({...e,SD_APPROVE_SEAL:"wrong"},"run"))
  assert.deepEqual(approved({...e, SD_APPROVE_SEAL:pin+":1500000"},"run"),{active:true,seal:true})
})

test("fresh, separate 75 and 5 outputs each require exact address, quantity, depth and unspent collateral",async () => {
  const id=ref(21).txHash, other=ref(22).txHash
  const config={ SD_WORKER_SEED_REF:id+"#0", SD_WORKER_COLLATERAL_REF:other+"#0", SD_WORKER_ADDRESS:address }
  const out=quantity=>({output_index:0,address,amount:[{unit:"lovelace",quantity}],consumed_by_tx:null})
  const outputs=[out("75000000"),out("5000000")]
  let height=120
  const runtime={
    tip:{height:122},manifest:{parameters:{bootstrapRef:ref(23)},bootstrapAddress:toBech32(issuer),drawReferenceAddress:toBech32(buyer)},
    provider:{get:async path=>{
      const i=path.includes(other)?1:0
      return path.endsWith("utxos")?{outputs:[outputs[i]]}:{block_height:i?height:115,valid_contract:true}
    }},
  }
  const check=over=>workerFunding(runtime,{...config,...over})
  assert.equal((await check()).address,address)
  await assert.rejects(check({SD_WORKER_ADDRESS:toBech32(issuer)}))
  await assert.rejects(check({SD_WORKER_ADDRESS:undefined}))
  height=121
  await assert.rejects(check(),/depth/)
  height=120
  outputs[1].consumed_by_tx=ref(45).txHash
  await assert.rejects(check(),/changed/)
  outputs[1]=out("5000001")
  await assert.rejects(check(),/output/)
})

test("one-second polling does not overlap",async () => {
  let ticks=0,active=0,pause=0
  await polling(async()=>{
    assert.equal(++active,1)
    await new Promise(r=>setTimeout(r,3))
    ticks++
    active--
  },()=>ticks<4,async ms=>{pause++;assert(ms<=1000&&ms>=0)})
  assert.deepEqual([ticks,pause,active],[4,3,0])
})
test("unknown delivery follows only the original hash across restarts and persists matched depth three", async () => {
  const record = {hash:ref(99).txHash,unsigned:"00"}
  let state={kind:"not_seen"},persisted=0
  const chain={txStatus:async(hash,req)=>{
    assert.equal(hash,record.hash)
    assert.equal(req.unsignedTxCbor,record.unsigned)
    return state
  }}
  const follow=()=>reconcile(chain,[record],()=>persisted++)
  assert.equal(await follow(),false)
  state={kind:"included",validContract:true,depth:2,effects:"verified"}
  assert.equal(await follow(),false)
  state.depth=3
  state.effects="mismatch"
  await assert.rejects(follow(),/effects/)
  state.effects="verified"
  state.validContract=false
  await assert.rejects(follow(),/invalid/)
  state.validContract=true
  assert(await follow())
  assert(await follow())
  assert.equal(persisted,1)
})

function sample() {
  const s = scripts(), w=world(s)
  const m = manifest(s,{drawAddress:toBech32({script:s.drawPolicy})})
  const status = { valid_contract:true, block_height:97 }
  let source = toBech32(buyer)
  const provider = {...w.provider, get:async path=>{
    const id=path.split("/")[1]
    if (/^txs\/[0-9a-f]{64}$/.test(path)) return {...status,hash:id}
    const result=await w.provider.get(path)
    return path.endsWith("/utxos")?{...result, inputs:[{address:source}]}:result
  }}
  const chain=createChainReader({provider,manifest:m}), ctx=chain.ctx
  const runtime={provider,manifest:m,chain,meshBuilder:tracking(meshBuilder()),evaluate:fakeEvaluate()}
  const funds=[w.put(ref(30),address,75000000n)]
  const wallet={address,utxos:async()=>funds,funds,reserved:w.put(ref(31),address,5000000n)}
  const seed={ref:ref(1),address:issuer,lovelace:40000000n,assets:{}}
  const factory={ref:ref(7),address:{script:ctx.factory},lovelace:2000000n,assets:{[ctx.factory+FACTORY_TOKEN_HEX]:1n},
    datum:{drawPolicy:ctx.policy,preset:1n,remaining:8n,admissionsEnd:T0+604800000n}}
  const created=P.create(ctx,{creator:issuer,seed,factory,settings:{ref:ref(8)},nowMs:T0})
  const id=created.drawId
  w.apply(created)
  const order=()=>w.apply(P.placeOrder(ctx,{drawId:id,owner:buyer,holder:buyer}))
  const block=time=>({time:Number(time/1000n),slot:Number(time/1000n)-1655683200,height:100})
  const pick=async(time,records=[],seal=false,wall=time)=>choose(runtime,await provider.fetchAddressUTxOs(m.drawAddress),
    block(time),inspectLedger(records),new Set([worker.key]),seal,Number(wall))
  return {wallet,w,created,id,order,block,pick,runtime,status,payer:a=>source=a}
}

test("unsigned Mesh builds for two separate Fills, optional direct contribution, then Merge carry the same authenticated draw and exact recipients",async () => {
  const {wallet,w,created,id,order,block,pick,runtime,status,payer} = sample()
  const t=created.terms, sale=T0+2000n
  order();order()
  status.block_height=99
  assert.equal(await pick(sale),undefined)
  status.block_height=98
  status.valid_contract=false
  assert.equal(await pick(sale),undefined)
  status.valid_contract=true
  payer(address)
  assert.equal(await pick(sale),undefined)
  payer(toBech32(buyer))
  const records=[]
  const step=async(job,time)=>{
    const task=await pick(time,records,true)
    assert.equal(task.job,job)
    const mode=job==="fill"||job==="contribute"?job:"settle"
    return perform(runtime,task,block(time),wallet,async (built,plan)=>{
      assert.equal(plan.action,job)
      const request={plan,built,mode,drawId:id,wallet,feeTotal:0n,count:records.length}
      const fee=authorizeFundedStep(request)
      assert(fee>0n)
      for(const bad of [{mode:"claim"},{drawId:"0".repeat(48)}])
        assert.throws(()=>authorizeFundedStep({...request,...bad}))
      if(job==="fill"){
        assert.equal(plan.outputs[1].address.key,buyer.key)
        assert.equal(plan.spends.length,2)
      }
      if(job==="contribute")assert(fee<=1500000n)
      w.apply(plan)
      records.push({id,job,fee:String(fee),hash:built.txHash,unsigned:built.tx,confirmed:{depth:3}})
      return {kind:"accepted",txHash:built.txHash}
    })
  }
  await step("fill",sale)
  await step("fill",sale+20000n)
  assert.equal(await pick(sale+40000n),undefined)
  assert.equal(await pick(t.close),undefined)
  assert.equal(await pick(t.close-1000n,records,true),undefined)
  assert.equal(await pick(t.sealEnd-59000n,records,true),undefined)
  await step("contribute",t.close)
  assert.equal(await pick(t.close+1000n,records,true),undefined)
  assert.throws(()=>inspectLedger([...records,records.at(-1)]))
  await step("merge",t.sealEnd)
  assert.equal((await pick(t.sealEnd+1000n,records)).job,"begin")
  assert.equal(await pick(t.refundAt,records),undefined)
  assert.equal(records.length,4)
})

test("the next valid fill follows spendable worker inputs even after 52 jobs and 48 tADA", async () => {
  const {wallet,id,order,block,pick,runtime} = sample()
  order()
  const sale = T0+2000n
  const task = await pick(sale)
  await perform(runtime,task,block(sale),wallet,async (built,plan) => {
    const records = Array.from({length:55}, (_,i) => {
      const tx = Transaction.fromCbor(built.tx)
      const body = tx.body()
      body.setFee(900000n+BigInt(i))
      tx.setBody(body)
      const unsigned = tx.toCbor()
      return {id,job:"fill",unsigned,hash:resolveTxHash(unsigned),fee:String(body.fee()),confirmed:{depth:3}}
    })
    const status = inspectLedger(records)
    assert(status.total > 48000000n)
    assert(!("spent" in status))
    assert.throws(()=>inspectLedger([...records, records[0]]),/ledger/)
    const request = {wallet,built,plan,mode:"fill",drawId:id}
    const fee = authorizeFundedStep(request)
    assert(fee > 0n)
    const short = structuredClone(wallet.funds)
    short[0].output.amount[0].quantity = String(fee-1n)
    assert.throws(()=>authorizeFundedStep({...request,wallet:{...wallet,funds:short}}),/insufficient/)
    const stale = guardedExecutor({scheduled:true, mode:"fill",id,wallet,records, runtime:{dep:{manifestDigest:pin}},
      env:{SD_APPROVE_SCHEDULE:pin+":52:48000000"}})
    await assert.rejects(stale(built,plan),/scheduler approval/)
    return {kind:"accepted",txHash:built.txHash}
  })
})
