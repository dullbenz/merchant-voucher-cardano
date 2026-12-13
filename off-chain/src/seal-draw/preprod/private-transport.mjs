// Private participant transport. Built-in modules only. No provider, wallet,
// standalone submit, worker, public relay or browser-facing credential.
import { createPrivateKey, X509Certificate } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { createServer, request } from "node:https"
import { isAbsolute } from "node:path"
import { checkServerIdentity } from "node:tls"

export const loopback = "127.0.0.1"
export const participantOrigin = "https://127.0.0.1:38460"
export const forwardPort = 38461
export const ingressPort = 38462
const fingerprint = (cert) => new X509Certificate(cert).fingerprint256.replaceAll(":", "").toLowerCase()
const sha = /^[0-9a-f]{64}$/
const get =
  /^\/api\/v1\/(context|draws(?:\/[a-f0-9]{48}|\?cursor=[a-zA-Z0-9_%.-]{1,1024})?|tx\/[a-f0-9]{64})$/
const wallet = /^\/api\/v1\/wallet\/(check|positions)$/
const intent = /^\/api\/v1\/intents(?:\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/witness)?$/
const session = /^__Host-sd_session=[A-Za-z0-9_-]{43}$/

function requireValue(ok) {
  if (!ok) throw Error("Private participant configuration refused")
}
export function privateKey(path) {
  requireValue(isAbsolute(path))
  const stat = lstatSync(path)
  requireValue(stat.isFile() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid())
  return readFileSync(path)
}

// Each end pins the peer independently. Never send a private key to the other end.
export function transportConfig(env, mode, now = Date.now()) {
  const digest = env.VITE_SEALDRAW_MANIFEST_SHA256
  const until = Number(env.SD_PAIR_UNTIL_MS)
  requireValue(sha.test(digest) && ["disabled", "open", "exits"].includes(mode))
  requireValue(Number.isSafeInteger(until) && until > now && until <= now + 4 * 60 * 60_000)
  const peer = readFileSync(env.SD_PEER_CERT)
  const pin = fingerprint(peer)
  const cert = readFileSync(env.SD_PAIR_CERT)
  const key = privateKey(env.SD_PAIR_KEY)
  const secret = createPrivateKey(key)
  requireValue(
    pin === env.SD_PEER_SHA256 &&
      new X509Certificate(cert).checkPrivateKey(secret) &&
      !new X509Certificate(peer).checkPrivateKey(secret),
  )
  if (mode !== "disabled") requireValue(env.SD_PAIR_APPROVAL === [digest, pin, mode, until].join(":"))
  return {
    digest,
    mode,
    until,
    pin,
    tls: {
      key,
      cert,
      ca: peer,
      minVersion: "TLSv1.3",
      rejectUnauthorized: true,
    },
  }
}

export function permitted(req, origin, mode) {
  const { method, url, headers: h } = req
  if (h.origin !== undefined && h.origin !== origin) return false
  if (h["sec-fetch-site"] && h["sec-fetch-site"] !== "same-origin") return false
  if (method === "GET") return get.test(url) && !h["transfer-encoding"] && !Number(h["content-length"] ?? 0)
  if (
    method !== "POST" ||
    h.origin !== origin ||
    h["content-type"] !== "application/json" ||
    !h["x-csrf-token"] ||
    h["transfer-encoding"] ||
    !/^\d{1,5}$/.test(h["content-length"]) ||
    Number(h["content-length"]) > 65536
  )
    return false
  if (wallet.test(url)) return true
  return ["open", "exits"].includes(mode) && intent.test(url) && Boolean(h["idempotency-key"])
}

function deny(res, status) {
  if (res.headersSent) return res.destroy()
  res.writeHead(status, { "cache-control": "no-store", "content-type": "application/json" })
  res.end('{"code":"unavailable"}')
}
function copy(headers, fields) {
  return Object.fromEntries(fields.filter((h) => headers[h] !== undefined).map((h) => [h, headers[h]]))
}
function validateOrigin(origin) {
  const url = new URL(origin)
  requireValue(url.origin === origin && url.protocol === "https:" && url.hostname === loopback && url.port)
}
// The service is behind a separate mutually authenticated loopback socket.
// Only the existing participant API is injected. No arbitrary destination.
export function privateIngress(config, api, origin = participantOrigin) {
  validateOrigin(origin)
  const server = createServer({ ...config.tls, requestCert: true, handshakeTimeout: 5000 }, (req, res) => {
    const h = req.headers
    const peer = req.socket.getPeerCertificate()?.raw
    if (
      !req.socket.authorized ||
      req.socket.remoteAddress !== loopback ||
      !peer ||
      fingerprint(peer) !== config.pin ||
      h.host !== loopback + ":" + server.address().port ||
      h.origin !== origin ||
      h["x-sd-release"] !== config.digest ||
      h["x-sd-mode"] !== config.mode ||
      h["x-sd-until"] !== String(config.until) ||
      Date.now() >= config.until ||
      !permitted(req, origin, config.mode)
    )
      return deny(res, 403)
    return api(req, res).catch(() => deny(res, 503))
  })
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  return server
}

// The browser talks to its own HTTPS origin. The helper dials only a fixed
// local forward. Authenticate the service before sending cookies or witnesses.
export function participantBridge(
  config,
  origin = participantOrigin,
  port = forwardPort,
  remotePort = ingressPort,
) {
  validateOrigin(origin)
  const options = {
    ...config.tls,
    hostname: loopback,
    port,
    agent: false,
    checkServerIdentity(hostname, cert) {
      const error = checkServerIdentity(hostname, cert)
      if (error) return error
      if (fingerprint(cert.raw) !== config.pin) return Error("Unexpected participant service")
    },
  }
  return async function relay(req, res) {
    try {
      if (
        "https://" + req.headers.host !== origin ||
        req.socket.remoteAddress !== loopback ||
        Date.now() >= config.until ||
        !permitted(req, origin, config.mode)
      )
        return deny(res, 403)
      const headers = copy(req.headers, ["content-type", "x-csrf-token", "idempotency-key"])
      headers.host = loopback + ":" + remotePort
      headers.origin = origin
      headers["x-sd-release"] = config.digest
      headers["x-sd-mode"] = config.mode
      headers["x-sd-until"] = String(config.until)
      const cookie = req.headers.cookie?.split(/;\s*/).find((c) => session.test(c))
      if (cookie) headers.cookie = cookie
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 65536) return deny(res, 413)
        chunks.push(chunk)
      }
      if (Date.now() >= config.until || size !== Number(req.headers["content-length"] ?? 0))
        return deny(res, 403)
      if (size) headers["content-length"] = String(size)
      // No retry, including on timeout. The UI tracks the original body hash.
      const upstream = request(
        { ...options, method: req.method, path: req.url, headers, signal: AbortSignal.timeout(14000) },
        (reply) => {
          const status = reply.statusCode
          if (
            !status ||
            (status >= 300 && status < 400) ||
            !reply.headers["content-type"]?.startsWith("application/json")
          ) {
            reply.resume()
            return deny(res, 503)
          }
          const out = copy(reply.headers, ["content-type", "x-csrf-token", "retry-after", "x-request-id"])
          const cookies = reply.headers["set-cookie"]
          if (cookies) {
            if (
              cookies.length !== 1 ||
              !session.test(cookies[0].split(";")[0]) ||
              !cookies[0].endsWith("; Secure; HttpOnly; SameSite=Strict") ||
              !cookies[0].includes("; Path=/;")
            ) {
              reply.resume()
              return deny(res, 503)
            }
            out["set-cookie"] = cookies
          }
          res.writeHead(status, { ...out, "cache-control": "no-store" })
          reply.on("error", () => res.destroy()).pipe(res)
        },
      )
      upstream.on("error", () => deny(res, 503))
      upstream.end(size ? Buffer.concat(chunks) : undefined)
    } catch {
      deny(res, 503)
    }
  }
}
