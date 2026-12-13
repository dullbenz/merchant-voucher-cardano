// These are the only endpoints the browser relay and the VPS accept.
// There is no arbitrary upstream URL, wallet, witness, job or submission route.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

export const origin = "https://sealdraw.vercel.app"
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
export function allowed(method, path) {
  if (method === "GET") return /^\/api\/v1\/(context|draws(?:\/[0-9a-f]{48})?)$/.test(path)
  return method === "POST" && ["/api/v1/wallet/check","/api/v1/wallet/positions"].includes(path)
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
  return createHmac("sha256", key).update(JSON.stringify([
    nonce, method, url, headers.origin, headers.cookie, headers["content-type"], headers["x-csrf-token"],
  ])).update(body).digest()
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
