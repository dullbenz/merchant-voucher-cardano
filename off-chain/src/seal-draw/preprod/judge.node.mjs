import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { proof, origin } from "../../../../lace-hosting/routes.mjs"
import { judgeMode, ingress, pin, restrictDeployment, heartbeat, participantControls } from "./judge.mjs"

test("exact release scope, eight creations, exits and disabled defaults", () => {
  const env = {VITE_SEALDRAW_MANIFEST_SHA256:pin}
  assert.equal(judgeMode(env), "disabled")
  for (const mode of ["exits","open"]) {
    assert.throws(() => judgeMode(env,mode))
    assert.equal(judgeMode({...env,SD_APPROVE_PREPROD:pin},mode),mode)
  }
  assert.throws(() => judgeMode({...env, SD_WORKER_MNEMONIC_FILE:"no"}))
  assert.throws(() => judgeMode({...env,VITE_SEALDRAW_MANIFEST_SHA256:"00".repeat(32)}))
  assert.throws(() => judgeMode(env,"submit"))
  const dep = {manifestDigest:pin, remainingCreates:8, capabilities:["create","claim","refund","order","cancel"]}
  assert.equal(restrictDeployment({...dep,remainingCreates:9},"open"),null)
  assert.deepEqual(restrictDeployment(dep,"disabled").capabilities,[])
  assert.deepEqual(restrictDeployment(dep,"exits").capabilities,["claim","refund","cancel"])
  assert.deepEqual(restrictDeployment(dep,"open"),dep)
})
test("absent, stale, paused, future or different release heartbeat is never reported as online", () => {
  const dir = mkdtempSync(join(tmpdir(),"heartbeat-"))
  try {
    const p = join(dir,"status")
    assert(!heartbeat(p))
    for (const [running,ms,digest,valid] of [[true,100,pin,true],[true,0,pin,false],[true,99999,pin,false],[true,100,"other",false],[false,100,pin,false]]) {
      writeFileSync(p, JSON.stringify({running,ms,pin:digest}),{mode:0o644})
      assert.equal(heartbeat(p,90000),valid)
    }
  } finally { rmSync(dir,{recursive:true}) }
})
test("route authentication binds all headers, body and idempotency key before handing off",async t => {
  const secret = randomBytes(32).toString("hex")
  let mode = "disabled", count = 0
  const server = ingress(secret, () => mode,async (req,res) => {
    for await (const chunk of req) assert(["","{}"].includes(chunk.toString()))
    count++
    res.writeHead(204)
    res.end()
  })
  t.after(() => server.close())
  server.listen(0,"127.0.0.1")
  await once(server,"listening")
  const base = "http://127.0.0.1:" + server.address().port
  const sign = (path,method="POST",extra={}) => {
    const body = Buffer.from(method==="GET"?"":"{}")
    const headers = {origin,...(method==="POST"?{"content-type":"application/json","idempotency-key":randomUUID()}:{}),...extra}
    headers["x-sealdraw-route"] = proof(secret,method,path,headers,body)
    return (modified={},data=body) => fetch(base+path,{method,headers:{...headers,...modified},body:method==="GET"?undefined:data}).then(r=>r.status)
  }
  const path = "/api/v1/intents"
  const read = sign("/api/v1/context","GET")
  assert.equal(await read(),204)
  assert.equal(await read(),401)
  assert.equal(await sign(path)(),403)
  assert.equal(await sign("/api/v1/wallet/check")(),204)
  mode = "open"
  assert.equal(await sign(path)({"idempotency-key":randomUUID()}),401)
  assert.equal(await sign(path)({"x-csrf-token":"other"}),401)
  assert.equal(await sign(path)({},"[]"),401)
  assert.equal(await sign(path, "POST",{origin:"https://wrong.invalid"})(),403)
  assert.equal(await sign(path, "POST",{"idempotency-key":"invalid"})(),403)
  assert.equal(await sign(path)(),204)
  assert.equal(await sign(path+"/"+randomUUID()+"/witness")(),204)
  assert.equal(await sign("/api/v1/tx/"+"a".repeat(64),"GET")(),204)
  for (const r of ["jobs","worker","sign","submit","tx","intents/missing/witness","admin"])
    assert.equal(await sign("/api/v1/"+r)(),404)
  assert.equal(count,5)
})

test("Lace actions stay available independently of automatic fills, including during worker restart", () => {
  const dir = mkdtempSync(join(tmpdir(),"pilot-status-"))
  try {
    const path = join(dir,"heartbeat")
    const env = {VITE_SEALDRAW_MANIFEST_SHA256:pin, SD_APPROVE_PREPROD:pin, SD_WORKER_HEARTBEAT:path}
    const dep = {manifestDigest:pin, remainingCreates:8, capabilities:["create","order","fill","cancel","claim"]}
    const open = participantControls(env,"open")
    const exits = participantControls(env,"exits")
    const disabled = participantControls(env)
    for (const live of [null,true,false,true]) {
      if (live !== null) writeFileSync(path, JSON.stringify({running:live,ms:Date.now(),pin}),{mode:0o644})
      assert.equal(open.workerStatus(),live ? "online" : "unknown")
      assert.equal(open.writeMode(),"open")
      assert.deepEqual(restrictDeployment(dep, open.writeMode()),dep)
      assert.deepEqual(restrictDeployment(dep, exits.writeMode()).capabilities,["cancel","claim"])
      assert.deepEqual(restrictDeployment(dep, disabled.writeMode()).capabilities,[])
    }
  } finally { rmSync(dir,{recursive:true}) }
})
