import { strict as assert } from "node:assert"
import { test } from "node:test"
import { randomBytes } from "node:crypto"
import { allowed, authenticate, origin, proof } from "./routes.mjs"
import relay from "./relay.mjs"

const key = randomBytes(32).toString("hex")
const method = "POST", path = "/api/v1/wallet/check"
const body = Buffer.from('{"networkId":0}')
const fields = { cookie:"__Host-sd_session=test", origin, "x-csrf-token":"session", "content-type":"application/json" }
const headers = { ...fields, "x-steel-route":proof(key, method, path, fields, body) }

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
  const prev = process.env.STEEL_ROUTE_SECRET
  const original = globalThis.fetch
  process.env.STEEL_ROUTE_SECRET = key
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
    if (prev === undefined) delete process.env.STEEL_ROUTE_SECRET
    else process.env.STEEL_ROUTE_SECRET = prev
  }
})
