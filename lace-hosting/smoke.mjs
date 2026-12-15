// Smoke-test the packaged handler (no Vercel admin access or wallet needed).
import { verifyRelease, verifyDraws } from "./verify-release.mjs"
import { pinList, RETAINED_PINS } from "../seal-draw-web/scripts/release-pins.mjs"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
const target = process.argv[2]
const pin = process.env.SEALDRAW_EXPECT_PIN
let base = target
let server
let origin = target
if (!target?.startsWith("https://")) {
  if (pin) {
    const { default: relay } = await import(pathToFileURL(join(target,"api/relay.mjs")))
    const { origin: alias } = await import("./routes.mjs")
    origin = alias
    process.env.SEALDRAW_ROUTE_SECRET = readFileSync(process.env.SEALDRAW_ROUTE_FILE,"utf8").trim()
    server = createServer((req,res) => {
      req.headers.host = new URL(origin).host
      req.url = req.url.replace("/api/v1/","/api/relay?__route=")
      return relay(req,res)
    })
  } else {
    const { default: connect } = await import(pathToFileURL(join(target, "api/connect.mjs")))
    const { origin: alias } = await import("./routes.mjs")
    origin = alias
    for (const headers of [{host:"retired.example.invalid"}, {host:new URL(origin).host,origin:"https://foreign.invalid"}, {host:new URL(origin).host,"sec-fetch-site":"cross-site"}]) {
      let code
      await connect({headers,method:"GET",url:"/api/v1/context"},{writeHead(status){code=status},end(){}})
      assert.equal(code,403)
    }
    server = createServer((req,res) => {
      req.headers.host = new URL(origin).host
      return connect(req,res)
    })
  }
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  base = "http://127.0.0.1:" + server.address().port
}
try {
  const r = await fetch(base + "/api/v1/context", { redirect: "error" })
  assert.equal(r.status, 200)
  const c = await r.json()
  assert(c.apiVersion === 1 && c.identity.ok && c.identity.magic === 1 && c.service.fresh)
  assert.equal(c.identity.pinnedBlock, "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8")
  if (pin) {
    // Older releases must still be served with their exits; a retained one cannot vanish.
    const legacy = pinList(process.env.SEALDRAW_EXPECT_LEGACY_PINS)
    for (const p of RETAINED_PINS) assert(p === pin || legacy.includes(p), "retained release missing from SEALDRAW_EXPECT_LEGACY_PINS")
    verifyRelease(c, pin, process.argv.slice(2), legacy)
    const list = await fetch(base + "/api/v1/draws", {redirect:"error"})
    assert.equal(list.status,200)
    const page = await list.json()
    verifyDraws(c, page)
    console.log("Verified", c.deployment.id, "remaining", c.deployment.remainingCreates, "draws", page.items.length, "request", c.requestId)
  } else assert(c.deployment === null && c.deploymentId === null && c.service.writeMode === "disabled" && !process.argv.includes("--open"))
  const cookie = r.headers.get("set-cookie")
  assert(cookie?.startsWith("__Host-sd_session=") && /Secure/i.test(cookie) && /HttpOnly/i.test(cookie))
  const headers = { cookie:cookie.split(";")[0], origin, "content-type":"application/json", "x-csrf-token":c.csrfToken }
  const address = "60" + randomBytes(28).toString("hex")
  const body = JSON.stringify({changeHex:address,receiveHex:address,networkId:0,magic:1,utxos:[],collateralRefs:[],finalPage:true})
  const post = (resource, h, data = body) => fetch(base + resource, {method:"POST", headers:h, body:data, redirect:"manual"})
  const w = await post("/api/v1/wallet/check", headers)
  assert.equal(w.status, 200)
  const b = await w.json()
  assert(b.networkState === "awaitingFunding" && b.bindingId === null && b.verifiedAvailable === "0")
  assert.equal((await post("/api/v1/wallet/check", {...headers,origin:"https://wrong.invalid"})).status,403)
  assert.equal((await post("/api/v1/wallet/check", {...headers,"x-csrf-token":"wrong"})).status,403)
  for (const name of ["intents","jobs","intents/missing/witness","worker","sign","submit"]) {
    const res = await post("/api/v1/" + name, headers)
    assert([403,404,405].includes(res.status), name + " unexpectedly returned " + res.status)
  }
  // Optional live read. Both refs are already in the published reviewer.
  // This is a chain-data match only. It never asserts wallet ownership.
  if (process.argv.includes("--historical-outputs")) {
    const require = createRequire(new URL("../seal-draw-web/package.json", import.meta.url))
    const { bech32 } = require("bech32")
    const blake = require("blakejs")
    const evidence = JSON.parse(readFileSync(new URL("../off-chain/deployments/preprod-demo.json", import.meta.url)))
    for (const [label, unspent] of [["timeout-refund", true], ["claim", false]]) {
      const step = evidence.fixtures.flatMap(f => f.steps).find(s => s.label === label)
      const { address, lovelace } = step.outputs[0]
      const { words, prefix } = bech32.decode(address, 120)
      assert.equal(prefix, "addr_test")
      const addressHex = Buffer.from(bech32.fromWords(words)).toString("hex")
      const valueDigest = blake.blake2bHex(Buffer.from(JSON.stringify([["lovelace", lovelace]])), undefined, 32)
      const ref = step.hash + "#1"
      const data = JSON.stringify({ ...JSON.parse(body), changeHex:addressHex, receiveHex:addressHex,
        utxos:[{ref, addressHex, valueDigest}] })
      const check = await post("/api/v1/wallet/check", headers, data)
      assert.equal(check.status, 200)
      const result = await check.json()
      assert.deepEqual(result.matchedRefs, unspent ? [ref] : [], label)
      assert.equal(result.networkState, unspent ? "verified" : "unverified", label)
      assert.equal(result.verifiedAvailable, unspent ? lovelace : "0", label)
      if (unspent && pin) {
        const p = await post("/api/v1/wallet/positions", headers, JSON.stringify({bindingId:result.bindingId}))
        assert.equal(p.status,200)
        assert.equal((await p.json()).deploymentId, c.deploymentId)
      }
    }
    console.log("Verified publicly recorded unspent refund and spent claim")
  }
  console.log("Verified Preprod pin, fresh slot", c.tip.slot, "empty account, session/CSRF, restricted routes, mode", c.service.writeMode)
} finally { server?.close() }
