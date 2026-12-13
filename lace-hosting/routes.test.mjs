import { strict as assert } from "node:assert"
import { test } from "node:test"
import { randomBytes } from "node:crypto"
import { Readable } from "node:stream"
import { allowed, authenticate, origin, upstream, proof } from "./routes.mjs"
import relay from "./relay.mjs"

const key = randomBytes(32).toString("hex")
const method = "POST", path = "/api/v1/wallet/check"
const body = Buffer.from('{"networkId":0}')
const fields = { cookie:"__Host-sd_session=test", origin, "x-csrf-token":"session", "content-type":"application/json" }
const headers = { ...fields, "x-sealdraw-route":proof(key, method, path, fields, body) }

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

test("no client write, worker, signer or submission path exists on either hop", async () => {
  for (const endpoint of ["jobs","intents","intents/id/witness","submit","sign","worker","wallet/sign","wallet/check/extra"]) {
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
