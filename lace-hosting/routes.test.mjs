import { strict as assert } from "node:assert"
import { test } from "node:test"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { readFileSync } from "node:fs"
import { allowed, readOnly, authenticate, origin, originOf, DEFAULT_ORIGIN, upstream, proof } from "./routes.mjs"
import { verifyRelease, verifyDraws, manifestDigest, expectedNetwork, IDENTITIES, ACTIONS } from "./verify-release.mjs"
import relay from "./relay.mjs"
// Automatic deployment (plan, host deployer, workflow guarantees) runs with these checks.
import "./deploy/deploy.test.mjs"

const key = randomBytes(32).toString("hex")
const method = "POST", path = "/api/v1/wallet/check"
const body = Buffer.from('{"networkId":0}')
const fields = { cookie:"__Host-sd_session=test", origin, "x-csrf-token":"session", "content-type":"application/json" }
const headers = { ...fields, "x-sealdraw-route":proof(key, method, path, fields, body) }

test("the product origin is one exact https origin per deployment", () => {
  assert.equal(originOf(""), DEFAULT_ORIGIN)
  assert.equal(originOf(undefined), DEFAULT_ORIGIN)
  assert.equal(originOf("https://app.sealdraw.example"), "https://app.sealdraw.example")
  for (const bad of ["http://app.sealdraw.example", "https://app.sealdraw.example/", "https://app.sealdraw.example/x",
    "https://app.sealdraw.example:8443", "https://u:p@app.sealdraw.example", "app.sealdraw.example", "https://app.sealdraw.example?x=1"])
    assert.throws(() => originOf(bad), /https origin/, bad)
})

test("request proofs bind method, path, query, body, CSRF, origin and session and are single-use", () => {
  const valid = authenticate(key)
  for (const [k,v] of Object.entries(fields)) assert(!valid(method,path,{...headers,[k]:v+"x"},body))
  assert(!valid("GET",path,headers,body))
  assert(!valid(method,path+"?extra=1",headers,body))
  assert(!valid(method,path,headers,Buffer.of(0)))
  assert(!authenticate(key,()=>Date.now()+31000)(method,path,headers,body))
  assert(valid(method,path,headers,body))
  assert(!valid(method,path,headers,body))
})

test("no worker, signer, malformed witness or raw submission path exists on either hop", async () => {
  for (const endpoint of ["jobs","intents/id/witness","submit","sign","worker","wallet/sign","wallet/check/extra"]) {
    for (const verb of ["POST","GET"]) {
      assert(!allowed(verb,"/api/v1/"+endpoint))
      const req = {url:"/api/relay?__route="+encodeURIComponent(endpoint), method:verb, headers:{host:new URL(origin).host,origin}}
      let code
      await relay(req,{writeHead(status){code=status},end(){}})
      assert.equal(code,403)
    }
  }
  assert(allowed(method,path))
  assert(allowed("GET","/api/v1/draws/"+"ab".repeat(24)))
  assert(!allowed("POST","/api/v1/draws"))
  assert(!allowed("GET","/api/v1/wallet/positions"))
})

test("rewritten routes forward only the API's draw filters", async () => {
  const priorHost = process.env.SEALDRAW_RELAY_HOST
  process.env.SEALDRAW_RELAY_HOST = "sealdraw-api.example.invalid"
  const prev = process.env.SEALDRAW_ROUTE_SECRET
  const original = globalThis.fetch
  process.env.SEALDRAW_ROUTE_SECRET = key
  try {
    const urls = []
    globalThis.fetch = async url => {
      urls.push(new URL(url))
      return Response.json({ok:true})
    }
    for (const [path, query] of [["context",""],["draws","&limit=4&phase=sale"]]) {
      const req = {url:"/api/relay?__route="+path+"&path="+path+query, method:"GET", headers:{host:new URL(origin).host}}
      let code
      await relay(req,{writeHead(status){code=status},end(){}})
      assert.equal(code,200)
    }
    assert.deepEqual(urls.map(u=>u.pathname+u.search), ["/api/v1/context","/api/v1/draws?limit=4&phase=sale"])
  } finally {
    globalThis.fetch = original
    if (priorHost === undefined) delete process.env.SEALDRAW_RELAY_HOST
    else process.env.SEALDRAW_RELAY_HOST = priorHost
    if (prev === undefined) delete process.env.SEALDRAW_ROUTE_SECRET
    else process.env.SEALDRAW_ROUTE_SECRET = prev
  }
})

test("only the canonical site is authorized on both hops", async () => {
  const original = globalThis.fetch
  const priorHost = process.env.SEALDRAW_RELAY_HOST
  process.env.SEALDRAW_RELAY_HOST = "sealdraw-api.example.invalid"
  const prev = process.env.SEALDRAW_ROUTE_SECRET
  process.env.SEALDRAW_ROUTE_SECRET = key
  const seen = []
  const valid = authenticate(key)
  try {
    globalThis.fetch = async (url,{method,headers,body}) => {
      assert(valid(method,new URL(url).pathname,headers,body ?? Buffer.alloc(0)))
      seen.push(headers.origin)
      return Response.json({ ok:true }, { headers:{"access-control-allow-origin":"*"} })
    }
    const call = async (site, origin, method = "POST", more = {}) => {
      const req = Object.assign(Readable.from([body]), {
        url: method === "GET" ? "/api/v1/context" : path,
        headers:{ ...fields, host:new URL(site).host, origin, ...more }, method,
      })
      let code
      await relay(req, {writeHead(status,h) {
        code=status
        assert(!Object.keys(h).some(k=>k.startsWith("access-control-")))
      },end(){}})
      return code
    }
    {
      const site = origin
      assert.equal(await call(site,undefined,"GET"),200)
      assert.equal(await call(site,site,"POST",{"sec-fetch-site":"same-origin"}),200)
      for (const other of ["https://retired.example.invalid","https://seal-draw-preprod-review.vercel.app",site+".invalid","null",""]) {
        assert.equal(await call(site,other),403)
        assert.equal(await call(site,other,"GET"),403)
        if (other.startsWith("https://"))
          assert.equal(await call(other,other),403)
      }
      assert.equal(await call(site,undefined),403)
      assert.equal(await call(site,site,"OPTIONS"),403)
      assert.equal(await call(site,undefined,"GET",{"sec-fetch-site":"cross-site"}),403)
    }
    assert.deepEqual(seen,[origin,origin])
  } finally {
    globalThis.fetch = original
    if (priorHost === undefined) delete process.env.SEALDRAW_RELAY_HOST
    else process.env.SEALDRAW_RELAY_HOST = priorHost
    if (prev === undefined) delete process.env.SEALDRAW_ROUTE_SECRET
    else process.env.SEALDRAW_ROUTE_SECRET = prev
  }
})

test("a relay host must be explicitly configured and contain only a DNS name", () => {
  for (const host of ["", "example.com", "sealdraw.vercel.app", "sealdraw.example/other", "sealdraw.example:1234", "sealdraw.example@invalid", "http://sealdraw.example"]) {
    assert.throws(() => upstream(host))
  }
  assert.equal(upstream("sealdraw-api.example.invalid"), "https://sealdraw-api.example.invalid")
})

test("only exact participant routes extend the read-only relay", () => {
  const txn = "/api/v1/tx/" + "12".repeat(32)
  const quote = "/api/v1/intents"
  const witness = quote + "/" + randomUUID() + "/witness"
  for (const [verb, path] of [["GET",txn],["POST",quote],["POST",witness]]) {
    assert(allowed(verb,path))
    assert(!readOnly(verb,path))
    for (const other of ["OPTIONS","PATCH","DELETE","PUT",verb === "GET" ? "POST" : "GET"])
      assert(!allowed(other,path))
    for (const extra of ["/","?x=1","/sign"]) assert(!allowed(verb,path+extra))
  }
  assert(!allowed("GET",txn.slice(0,-1)))
  assert(!allowed("POST",witness.replace("witness","submit")))
})

test("a participant request binds the UUID, body, CSRF and session without passing unrelated headers",async () => {
  const previous=globalThis.fetch
  const env={...process.env}
  const k=randomUUID()
  const cookie="__Host-sd_session=" + randomBytes(32).toString("base64url")
  const csrf=randomBytes(32).toString("base64url")
  const base={host:new URL(origin).host,origin,"content-type":"application/json",cookie:"other=drop; "+cookie,
    "x-csrf-token":csrf,"idempotency-key":k,"sec-fetch-site":"same-origin",authorization:"discard","x-sealdraw-route":"discard"}
  const seen=[]
  const call=async (route,extra={},data=body) => {
    const req=Object.assign(Readable.from([data]),{url:"/api/relay?__route="+route,method:"POST",headers:{...base,...extra}})
    let status
    await relay(req,{writeHead(code){status=code},end(){}})
    return status
  }
  try {
    process.env.SEALDRAW_ROUTE_SECRET=key
    process.env.SEALDRAW_RELAY_HOST="sealdraw-relay.example.invalid"
    const valid=authenticate(key)
    globalThis.fetch=async (url,opts)=>{
      const path=new URL(url).pathname
      const h=opts.headers
      assert.equal(h.authorization,undefined)
      assert.equal(h.cookie,cookie)
      assert.equal(h["idempotency-key"],k)
      assert.equal(h["x-csrf-token"],csrf)
      assert.deepEqual(opts.body,body)
      assert(!valid("POST",path,{...h,"idempotency-key":randomUUID()},body))
      assert(!valid("POST",path,{...h,"idempotency-key":undefined},body))
      assert(valid("POST",path,h,body))
      assert(!valid("POST",path,h,body))
      seen.push(path)
      return Response.json({apiVersion:1},{status:path.endsWith("/witness") ? 202 : 201})
    }
    const witness="intents/"+randomUUID()+"/witness"
    for (const change of [{cookie:""},{"x-csrf-token":""},{"idempotency-key":undefined},{"idempotency-key":"invalid"},
      {origin:undefined},{origin:"https://seal-draw-preprod-review.vercel.app"},{"sec-fetch-site":"cross-site"},{"content-type":"text/plain"}])
      assert.equal(await call("intents",change),403)
    assert.equal(await call("intents&__route=jobs"),403)
    assert.equal(await call("intents",{},Buffer.alloc(65537)),413)
    assert.equal(await call("intents"),201)
    assert.equal(await call(witness),202)
    assert.deepEqual(seen,["/api/v1/intents","/api/v1/"+witness])
    globalThis.fetch=async()=>{throw Error("interrupted")}
    assert.equal(await call(witness),503)
  } finally {
    globalThis.fetch=previous
    for(const name of ["SEALDRAW_ROUTE_SECRET","SEALDRAW_RELAY_HOST"]) {
      if(env[name]===undefined)delete process.env[name]
      else process.env[name]=env[name]
    }
  }
})

test("release smoke requires paused deployment by default and a ready worker to open", () => {
  const ref = "01".repeat(32)+"#0", ref2 = "01".repeat(32)+"#1"
  const manifest = {factoryHex:"factory", factoryUnit:"unit", id:"id", network:"preprod", policy:"policy",
    preset:{capacity:8}, scriptHex:"script", scriptRefs:[ref,ref2], verifierHash:"verifier"}
  const digest = createHash("sha256").update(JSON.stringify(manifest)).digest("hex")
  assert.equal(manifestDigest(manifest), digest)
  const c = {
    apiVersion:1, deploymentId:"id", tip:{hash:"12".repeat(32),slot:"234",observedAt:new Date().toISOString()},
    identity:{ok:true,network:"preprod",magic:1,systemStart:1654041600,
      pinnedBlock:"6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8"},
    service:{fresh:true,writeMode:"disabled",workerStatus:"paused"},
    deployment:{...manifest,manifestDigest:digest,factoryRef:ref,settingsRef:ref,capabilities:[]}
  }
  const page = {deploymentId:"id",items:[{admissibleActions:["order"]}]}
  verifyRelease(c,digest,[],[],"preprod")
  // The same release is refused when the check expects mainnet.
  assert.throws(()=>verifyRelease(c,digest,[],[],"mainnet"))
  assert.throws(()=>verifyDraws(c,page))
  assert.throws(()=>verifyRelease(c,digest,["--open"],[],"preprod"))
  c.service.writeMode = "open"
  c.deployment.capabilities = [...ACTIONS]
  const check = () => verifyRelease(c,digest,["--open"],[],"preprod")
  assert.throws(check)
  c.service.workerStatus = "online"
  check()
  verifyDraws(c,page)
  assert.throws(()=>verifyRelease(c,digest,[],[],"preprod"))
  for (const [object,k,bad] of [
    [c.service,"fresh",false],[c.identity,"magic",2],[c.identity,"network","mainnet"],[c.tip,"observedAt",new Date(0).toISOString()],
    [c.deployment,"policy","changed"],[c.deployment,"verifierHash","changed"],[c.deployment,"network","mainnet"],
    [c.deployment,"scriptRefs",[ref]],[c.deployment,"scriptRefs",[ref,ref]],
    [c.deployment,"capabilities",["create","order","submit"]],
  ]) {
    const saved=object[k]
    object[k]=bad
    assert.throws(check, k)
    object[k]=saved
  }
  page.items[0].admissibleActions = ["sign"]
  assert.throws(()=>verifyDraws(c,page))
  assert.equal(expectedNetwork(""), "preprod")
  assert.equal(expectedNetwork("mainnet"), "mainnet")
  assert.throws(()=>expectedNetwork("preview"))
})

test("the release checks copy the service's identities and actions exactly", () => {
  // CI runs plain Node, so verify-release.mjs holds a copy; it must match the TypeScript sources.
  const src = (p) => readFileSync(new URL("../off-chain/src/seal-draw/service/" + p, import.meta.url), "utf8")
  const id = src("identity.ts")
  for (const [network, p] of Object.entries(IDENTITIES)) {
    const block = id.slice(id.indexOf(network + ": {"))
    const body = block.slice(0, block.indexOf("},\n  }") + 1 || undefined)
    assert.match(body, new RegExp("magic: " + p.magic + ","), network)
    assert.match(body, new RegExp("systemStart: " + p.systemStart + ","), network)
    assert.match(body, new RegExp('hash: "' + p.pinnedBlock + '"'), network)
  }
  const actions = /USER_ACTIONS[^=]*= \[([^\]]*)\]/.exec(src("schema.ts"))[1].match(/"[A-Za-z]+"/g).map(a => a.slice(1, -1))
  assert.deepEqual(actions, [...ACTIONS])
})
