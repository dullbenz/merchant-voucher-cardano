import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { ingress } from "./judge.mjs"
import { archiveRoute } from "./archive-route.mjs"
import { proof, origin } from "../../../../lace-hosting/routes.mjs"

test("archive requires signed GET with exact deployment and a bounded, unambiguous query", async t => {
  const key = "cc".repeat(32), id = "preprod-example"
  let reads = 0
  const reader = {async listResults(input) {
    reads++
    assert.deepEqual(input,{deploymentId:id, limit:2, cursor:"1"})
    return {items:[{id:"test"}],nextCursor:null}
  }}
  const server = ingress(key, () => "disabled", () => assert.fail("unexpected service call"), archiveRoute(reader,id))
  t.after(() => server.close())
  server.listen(0,"127.0.0.1")
  await once(server,"listening")
  const base = "http://127.0.0.1:" + server.address().port
  const good = "/api/v1/results?deploymentId=" + id + "&limit=2&cursor=1"
  const req = (url, signed=true, method="GET") => fetch(base+url,{method,headers:{origin,
    ...(signed && {"x-sealdraw-route":proof(key,method,url,{origin},Buffer.alloc(0))})}})
  assert.equal((await req(good,false)).status,401)
  assert.equal((await req(good,true,"POST")).status,404)
  assert.equal((await req(good+"&limit=2")).status,400)
  assert.equal((await req(good.replace("limit=2","limit=26"))).status,400)
  assert.equal((await req(good.replace(id,"wrong"))).status,404)
  const response = await req(good)
  assert.equal(response.status,200)
  assert.equal(response.headers.get("cache-control"),"private, no-store")
  const data = await response.json()
  assert.equal(data.deploymentId,id)
  assert.equal(data.apiVersion,1)
  assert.equal(data.items[0].id,"test")
  assert.equal(reads,1)
})
