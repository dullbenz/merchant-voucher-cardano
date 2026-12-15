// Smoke-test the packaged relay or the published site (no Vercel admin access or wallet needed).
//
//   SEALDRAW_EXPECT_PIN=<pin> [SEALDRAW_NETWORK=mainnet|preprod] node lace-hosting/smoke.mjs <site URL | package dir> [--open]
//
// A package directory is served locally through its relay to the VPS named by
// SEALDRAW_RELAY_HOST, signed with the route secret in SEALDRAW_ROUTE_FILE.
import { verifyRelease, verifyDraws, verifyIdentity, expectedNetwork } from "./verify-release.mjs"
import { pinList, RETAINED_PINS } from "../seal-draw-web/scripts/release-pins.mjs"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
const target = process.argv[2]
const pin = process.env.SEALDRAW_EXPECT_PIN
const network = expectedNetwork()
assert(/^[0-9a-f]{64}$/.test(pin ?? ""), "set SEALDRAW_EXPECT_PIN to the reviewed public manifest digest")
let base = target
let server
let origin = target?.replace(/\/$/, "")
if (!target?.startsWith("https://")) {
  const { default: relay } = await import(pathToFileURL(join(target, "api/relay.mjs")))
  const { origin: alias } = await import("./routes.mjs")
  origin = alias
  process.env.SEALDRAW_ROUTE_SECRET = readFileSync(process.env.SEALDRAW_ROUTE_FILE, "utf8").trim()
  server = createServer((req, res) => {
    req.headers.host = new URL(origin).host
    req.url = req.url.replace("/api/v1/", "/api/relay?__route=")
    return relay(req, res)
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  base = "http://127.0.0.1:" + server.address().port
}
try {
  const r = await fetch(base + "/api/v1/context", { redirect: "error" })
  assert.equal(r.status, 200)
  const c = await r.json()
  verifyIdentity(c, network)
  // Older releases must still be served with their exits; a retained one cannot vanish.
  const legacy = pinList(process.env.SEALDRAW_EXPECT_LEGACY_PINS)
  for (const p of RETAINED_PINS) assert(p === pin || legacy.includes(p), "retained release missing from SEALDRAW_EXPECT_LEGACY_PINS")
  verifyRelease(c, pin, process.argv.slice(2), legacy, network)
  const list = await fetch(base + "/api/v1/draws", { redirect: "error" })
  assert.equal(list.status, 200)
  const page = await list.json()
  verifyDraws(c, page)
  const cookie = r.headers.get("set-cookie")
  assert(cookie?.startsWith("__Host-sd_session=") && /Secure/i.test(cookie) && /HttpOnly/i.test(cookie))
  const headers = { cookie: cookie.split(";")[0], origin, "content-type": "application/json", "x-csrf-token": c.csrfToken }
  // An empty enterprise key address on the expected network.
  const address = (network === "mainnet" ? "61" : "60") + randomBytes(28).toString("hex")
  const body = JSON.stringify({ changeHex: address, receiveHex: address, networkId: network === "mainnet" ? 1 : 0, magic: c.identity.magic, utxos: [], collateralRefs: [], finalPage: true })
  const post = (resource, h, data = body) => fetch(base + resource, { method: "POST", headers: h, body: data, redirect: "manual" })
  const w = await post("/api/v1/wallet/check", headers)
  assert.equal(w.status, 200)
  const b = await w.json()
  assert(b.networkState === "awaitingFunding" && b.bindingId === null && b.verifiedAvailable === "0")
  assert.equal((await post("/api/v1/wallet/check", { ...headers, origin: "https://wrong.invalid" })).status, 403)
  assert.equal((await post("/api/v1/wallet/check", { ...headers, "x-csrf-token": "wrong" })).status, 403)
  for (const name of ["intents", "jobs", "intents/missing/witness", "worker", "sign", "submit"]) {
    const res = await post("/api/v1/" + name, headers)
    assert([403, 404, 405].includes(res.status), name + " unexpectedly returned " + res.status)
  }
  console.log("Verified", network, c.deployment.id, "pin", pin.slice(0, 16), "fresh slot", c.tip.slot, "draws", page.items.length,
    "empty account, session/CSRF, restricted routes, mode", c.service.writeMode)
} finally { server?.close() }
