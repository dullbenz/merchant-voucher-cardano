// The private VPS endpoint serves read-only API v1 over a loopback-only
// published port behind Caddy. It has no signing or submission transport.
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { Readable } from "node:stream"
import { allowed, authenticate, origin, fallback, receive, refuse } from "./routes.mjs"
import { readChain } from "./connect.mjs"
import { createApp } from "../off-chain/src/steel-draw/service/app.ts"
import { MemoryStore } from "../off-chain/src/steel-draw/service/store.ts"
import { loadManifest } from "../off-chain/src/steel-draw/chain/manifest.mjs"
import { createChainReader } from "../off-chain/src/steel-draw/adapters/chain-reader.mjs"
import { pin } from "../off-chain/src/steel-draw/adapters/wire.mjs"
import { observer } from "../off-chain/src/steel-draw/worker/observe.mjs"

const check = ok => { if (!ok) throw Error("pilot verification failed") }
const digest = process.env.STEEL_PUBLIC_PIN
const manifest = { ...loadManifest(process.env.STEEL_PUBLIC_MANIFEST), capabilities:[] }
check(pin(manifest) === digest && manifest.manifestDigest === digest)
const secret = readFileSync(process.env.STEEL_ROUTE_FILE, "utf8").trim()
check(/^[a-f0-9]{64}$/.test(secret))
const valid = authenticate(secret)
const publicChain = readChain()
const carrier = observer(manifest)
const provider = {
  get: carrier.get,
  async fetchAddressUTxOs(address) {
    check(/^addr_test1[0-9a-z]{20,110}$/.test(address))
    const utxos = []
    const seen = new Set()
    for (let page = 0; page < 32; page++) {
      const r = await fetch("https://preprod.koios.rest/api/v1/address_utxos?order=tx_hash.asc,tx_index.asc&limit=100&offset=" + page*100, {
        method:"POST", headers:{"content-type":"application/json"}, redirect:"error", cache:"no-store",
        body:JSON.stringify({_addresses:[address], _extended:true}), signal:AbortSignal.timeout(6000),
      })
      check(r.ok)
      const rows = await r.json()
      check(Array.isArray(rows) && rows.length <= 100)
      for (const row of rows) {
        const ref = row.tx_hash + "#" + row.tx_index
        check(row.address === address && row.is_spent === false && /^[0-9a-f]{64}$/.test(row.tx_hash) &&
          Number.isSafeInteger(row.tx_index) && row.tx_index >= 0 && !seen.has(ref))
        seen.add(ref)
        utxos.push(carrier.toUTxO(row, row.tx_hash))
      }
      if (rows.length < 100) return utxos
    }
    throw Error("incomplete address scan")
  },
}

const reader = createChainReader({ provider, manifest })
const chain = {
  identity:publicChain.identity, resolveRefs:publicChain.resolveRefs,
  listDraws:reader.listDraws, getDraw:reader.getDraw, positions:reader.positions,
  async deployment() {
    const [, dep] = await Promise.all([carrier.get("blocks/latest"), reader.deployment()])
    check(dep?.settingsRef && dep.factoryRef && dep.manifestDigest === digest)
    return dep
  },
}

// Each approved origin owns its own session and binding store.
const apis = new Map([origin, fallback].map(origin => [origin, createApp({ config:{ origin, network:"preprod", manifestDigest:digest }, chain,
  clock:{ nowMs:Date.now }, store:new MemoryStore(), builder:null, submitter:null,
  writeMode:() => "disabled", workerStatus:() => "paused",
  log:({ requestId, status, route }) => console.log(JSON.stringify({ requestId, status, route })),
})]))
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, origin).pathname
    if (!allowed(req.method, path)) return refuse(res,404)
    if (!req.headers["x-steel-route"]) return refuse(res,401)
    const body = await receive(req)
    if (!valid(req.method,req.url,req.headers,body)) return refuse(res,401)
    // Before the alias migration the original relay signed GET without an Origin.
    // Only that legacy read path may use the fallback session namespace.
    const api = apis.get(req.headers.origin ?? (req.method === "GET" ? fallback : undefined))
    if (!api) return refuse(res,403)
    const input = Object.assign(Readable.from([body]), {
      headers:req.headers, method:req.method, url:req.url, socket:req.socket,
    })
    await api(input,res)
  } catch {
    if (!res.headersSent) refuse(res,503)
    else res.destroy()
  }
})
server.requestTimeout = 15000
server.headersTimeout = 10000
server.listen(18789, process.env.STEEL_CONTAINER === "1" ? "0.0.0.0" : "127.0.0.1")
