// Smoke-test the packaged handler (no Vercel admin access or wallet needed).
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
const target = process.argv[2]
let base = target
let server
let origin = target
if (!target?.startsWith("https://")) {
  const { onboarding } = await import(pathToFileURL(join(target, "api/connect.mjs")))
  origin = "https://pilot.invalid"
  server = createServer(onboarding(origin))
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  base = "http://127.0.0.1:" + server.address().port
}
try {
  const r = await fetch(base + "/api/v1/context", { redirect: "error" })
  assert.equal(r.status, 200)
  const c = await r.json()
  assert(c.apiVersion === 1 && c.identity.ok && c.identity.magic === 1 && c.service.fresh)
  assert.equal(c.identity.pinnedBlock, "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8")
  assert(c.deployment === null && c.deploymentId === null && c.service.writeMode === "disabled")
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
  for (const name of ["intents","jobs","intents/missing/witness"]) {
    const res = await post("/api/v1/" + name, headers)
    assert([403,404,405].includes(res.status), name + " unexpectedly returned " + res.status)
  }
  // Optional live read. Both refs are already in the published reviewer.
  // This is a chain-data match only. It never asserts wallet ownership.
  if (process.argv.includes("--historical-outputs")) {
    const require = createRequire(new URL("../steel-draw-web/package.json", import.meta.url))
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
    }
    console.log("Verified publicly recorded unspent refund and spent claim")
  }
  console.log("Verified Preprod pin, fresh slot", c.tip.slot, "empty account, session/CSRF and disabled transaction routes")
} finally { server?.close() }
