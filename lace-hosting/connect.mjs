// Same-origin onboarding only. Two routes, no credentials, signing, storage
// backend or submission path. A verified release needs the persistent API.
import { siteFor, refuse } from "./routes.mjs"
import { bech32 } from "bech32"
import blake from "blakejs"
import { createApp } from "../off-chain/src/seal-draw/service/app.ts"
import { PREPROD, slotToPosix } from "../off-chain/src/seal-draw/service/identity.ts"
import { MemoryStore } from "../off-chain/src/seal-draw/service/store.ts"

const provider = "https://preprod.koios.rest/api/v1/"
const hash = /^[0-9a-f]{64}$/
const check = ok => { if (!ok) throw Error("Unverified Preprod response") }

async function query(resource, body) {
  const response = await fetch(provider + resource, {
    redirect: "error", signal: AbortSignal.timeout(8_000), cache: "no-store",
    ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  })
  check(response.ok)
  const rows = await response.json()
  check(Array.isArray(rows))
  return rows
}

export function readChain(fetchRows = query) {
  const cache = new Map()
  async function one(resource, ttl) {
    const last = cache.get(resource)
    if (last && last.expires > Date.now()) return last.row
    const rows = await fetchRows(resource)
    check(rows.length === 1)
    cache.set(resource, { row: rows[0], expires: Date.now() + ttl })
    return rows[0]
  }
  return {
    deployment: async () => null,
    async identity() {
      const [g, b, p, t] = await Promise.all([
        one("genesis", 3_600_000),
        one("blocks?block_height=eq." + PREPROD.pinnedBlock.height, 3_600_000),
        one("epoch_params?limit=1&select=protocol_major,max_tx_size,coins_per_utxo_size", 60_000),
        one("tip", 10_000),
      ])
      check(g.networkid === "Testnet" && Number(g.slotlength) === 1 && Number(g.networkmagic) === PREPROD.magic &&
        g.systemstart === PREPROD.systemStart && b.block_height === PREPROD.pinnedBlock.height &&
        b.hash === PREPROD.pinnedBlock.hash && p.protocol_major === 11 && p.max_tx_size === 16384 &&
        Number(p.coins_per_utxo_size) === 4310 && t.era === "Conway" && hash.test(t.hash) &&
        t.block_height >= b.block_height && Number(slotToPosix(BigInt(t.abs_slot))) === t.block_time &&
        t.block_time * 1000 <= Date.now() + 2000)
      return { magic: Number(g.networkmagic), systemStart: g.systemstart,
        pinnedBlock: { height: b.block_height, hash: b.hash },
        tip: { slot: String(t.abs_slot), hash: t.hash, observedAt: new Date().toISOString() } }
    },
    async resolveRefs(refs) {
      check(refs.length > 0 && refs.length <= 50 && refs.every(r => /^[0-9a-f]{64}#(0|[1-9][0-9]{0,9})$/.test(r)))
      const rows = await fetchRows("utxo_info", { _utxo_refs: refs, _extended: true })
      const out = new Map()
      for (const row of rows) {
        const ref = row.tx_hash + "#" + row.tx_index
        check(refs.includes(ref) && !out.has(ref))
        if (row.is_spent !== false) continue
        const { prefix, words } = bech32.decode(row.address, 120)
        const raw = Buffer.from(bech32.fromWords(words))
        check(prefix === "addr_test" && raw.length >= 29 && (raw[0] & 15) === 0)
        check(Array.isArray(row.asset_list) && /^[0-9]+$/.test(row.value))
        const assets = new Map([["lovelace", BigInt(row.value).toString()]])
        for (const a of row.asset_list) {
          const unit = a.policy_id + (a.asset_name ?? "")
          check(/^[a-f0-9]{56}([a-f0-9]{2}){0,32}$/.test(unit) && !assets.has(unit) && /^[1-9][0-9]*$/.test(a.quantity))
          assets.set(unit, String(a.quantity))
        }
        const bytes = Buffer.from(JSON.stringify([...assets].sort(([a],[b]) => a < b ? -1 : 1)))
        out.set(ref, { addressHex: raw.toString("hex"), valueDigest: blake.blake2bHex(bytes, undefined, 32),
          lovelace: assets.get("lovelace"), adaOnly: assets.size === 1 })
      }
      return out
    },
  }
}

export function onboarding(origin, chain = readChain()) {
  const handler = createApp({ config: { origin, network: "preprod" }, chain,
    writeMode: () => "disabled", workerStatus: () => "paused", clock: { nowMs: Date.now },
    store: new MemoryStore(), builder: null, submitter: null })
  return async (req, res) => {
    const pathname = new URL(req.url, origin).pathname
    const context = req.method === "GET" && ["/api/v1/context", "/api/connect"].includes(pathname)
    const wallet = req.method === "POST" && ["/api/v1/wallet/check", "/api/connect"].includes(pathname)
    if (!context && !wallet) return res.writeHead(404, {"Cache-Control":"no-store"}).end()
    req.url = context ? "/api/v1/context" : "/api/v1/wallet/check"
    return handler(req, res)
  }
}

let api
export default function serve(req,res) {
  const origin = siteFor(req.headers.host)
  if (!origin || (req.headers.origin !== undefined && req.headers.origin !== origin) ||
      (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) return refuse(res, 403)
  api ??= onboarding(origin)
  return api(req,res)
}
