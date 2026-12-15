// These are the only endpoints the browser relay and the VPS accept.
// No administrative, worker, raw submission or server-signing route.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

/**
 * The product origin, one per deployment: SEALDRAW_ORIGIN, the same value on
 * the relay and the VPS (default: the public app). An exact https origin with
 * no path, port, credentials or query: browser requests must come from it.
 */
export const DEFAULT_ORIGIN = "https://sealdraw.vercel.app"
export function originOf(value) {
  const v = String(value ?? "").trim() || DEFAULT_ORIGIN
  let u
  try { u = new URL(v) } catch { throw Error("SEALDRAW_ORIGIN must be an https origin") }
  if (u.protocol !== "https:" || u.origin !== v || u.port || u.username || u.password) throw Error("SEALDRAW_ORIGIN must be an https origin")
  return v
}
export const origin = originOf(process.env.SEALDRAW_ORIGIN)
const host = new URL(origin).host
export const siteFor = requested => requested === host ? origin : undefined
// Provision the same exact DNS name on the relay and Caddy. Never take it from the incoming request.
export function upstream(hostname = process.env.SEALDRAW_RELAY_HOST) {
  if (typeof hostname !== "string" || hostname.length > 253 ||
      !/^sealdraw(?:-[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(hostname) ||
      hostname.split(".").some(label => label.length > 63) || hostname === host) throw Error("invalid relay host")
  return "https://" + hostname
}
export const maxBody = 65536
export function readOnly(method, path) {
  if (method === "GET") return /^\/api\/v1\/(context|results|draws(?:\/[0-9a-f]{48})?)$/.test(path)
  return method === "POST" && ["/api/v1/wallet/check","/api/v1/wallet/positions"].includes(path)
}

// The browser creates the UUID once and reuses it on the corresponding witness.
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
const key = new RegExp("^" + uuid + "$")
const witness = new RegExp("^/api/v1/intents/" + uuid + "/witness$")
export function allowed(method, path) {
  if (readOnly(method, path)) return true
  if (method === "GET") return /^\/api\/v1\/tx\/[a-f0-9]{64}$/.test(path)
  return method === "POST" && (path === "/api/v1/intents" || witness.test(path))
}
export function intentKey(value) {
  return typeof value === "string" && key.test(value)
}

export async function receive(req) {
  if (Number(req.headers["content-length"]) > maxBody) throw Error("too large")
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBody) throw Error("too large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function mac(key, nonce, method, url, headers, body) {
  if (!/^[0-9a-f]{64}$/.test(key)) throw Error("missing route configuration")
  const fields = [
    nonce, method, url, headers.origin, headers.cookie, headers["content-type"], headers["x-csrf-token"],
  ]
  // Existing read-only requests retain their exact wire encoding.
  if (headers["idempotency-key"] !== undefined) fields.push(headers["idempotency-key"])
  return createHmac("sha256", key).update(JSON.stringify(fields)).update(body).digest()
}

export function proof(key, method, url, headers, body) {
  const nonce = Date.now() + "." + randomBytes(16).toString("hex")
  return nonce + "." + mac(key, nonce, method, url, headers, body).toString("hex")
}

export function authenticate(key, now = Date.now) {
  const recent = new Map()
  return (method, url, headers, body) => {
    const value = headers["x-sealdraw-route"]
    if (typeof value !== "string" || !/^\d{13}\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(value)) return false
    const [stamp, id, tag] = value.split(".")
    const time = now()
    if (Math.abs(time - Number(stamp)) > 30000 || recent.has(id)) return false
    if (!timingSafeEqual(mac(key, stamp + "." + id, method, url, headers, body), Buffer.from(tag, "hex"))) return false
    for (const [k, expires] of recent) if (expires < time) recent.delete(k)
    if (recent.size >= 8192) return false
    recent.set(id, Number(stamp) + 30000)
    return true
  }
}

export function refuse(res, status) {
  res.writeHead(status, { "Cache-Control":"no-store", "Content-Type":"application/json" })
  res.end(JSON.stringify({ code:status === 503 ? "chain_unavailable" : "unavailable" }))
}
