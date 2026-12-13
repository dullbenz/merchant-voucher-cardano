// Local integration test only. Both peers are ephemeral loopback servers.
// No external target, operator credential, network submitter or production import.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer, request } from "node:https"
import { join } from "node:path"

function peer(folder, name) {
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", name + ".key",
    "-out", name + ".crt", "-days", "1", "-subj", "/CN=" + name,
    "-addext", "subjectAltName=IP:127.0.0.1",
  ], { cwd: folder, stdio: "ignore" })
  const cert = readFileSync(join(folder, name + ".crt"))
  return { key: readFileSync(join(folder, name + ".key")), cert }
}

const fingerprint = (cert) => new X509Certificate(cert).fingerprint256
const get = /^\/api\/v1\/(context|draws(?:\/[a-f0-9]{48}|\?cursor=[a-zA-Z0-9_%.-]{1,1024})?|tx\/[a-f0-9]{64})$/
const post = /^\/api\/v1\/(wallet\/(check|positions)|intents(?:\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/witness)?)$/
function allowed(req, origin) {
  const { method, url, headers: h } = req
  if (h.origin !== undefined && h.origin !== origin) return false
  if (h["sec-fetch-site"] && h["sec-fetch-site"] !== "same-origin") return false
  if (method === "GET") return get.test(url) && !h["transfer-encoding"] && !Number(h["content-length"] || 0)
  return method === "POST" && h.origin === origin && post.test(url) &&
    h["content-type"] === "application/json" && Boolean(h["x-csrf-token"])
}

function deny(res, status) {
  if (res.headersSent) return res.destroy()
  res.writeHead(status, { "cache-control": "no-store", "content-type": "application/json" })
  res.end('{"code":"unavailable"}')
}
function copy(headers, fields) {
  return Object.fromEntries(fields.filter((h) => headers[h] !== undefined).map((h) => [h, headers[h]]))
}

export async function testTransport(folder, origin, api) {
  assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/)
  const client = peer(folder, "browser-helper")
  const server = peer(folder, "test-service")
  const clientPin = fingerprint(client.cert)
  const serverPin = fingerprint(server.cert)
  let calls = 0
  const backend = createServer({
    ...server, ca: client.cert, requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3",
  }, (req, res) => {
    if (!req.socket.authorized || req.socket.getPeerCertificate().fingerprint256 !== clientPin ||
        req.headers.host !== "127.0.0.1:" + backend.address().port || !allowed(req, origin))
      return deny(res, 403)
    calls++
    api(req, res).catch(() => deny(res, 503))
  })
  await new Promise((resolve, reject) => backend.once("error", reject).listen(0, "127.0.0.1", resolve))
  const port = backend.address().port
  const options = {
    hostname: "127.0.0.1", port, agent: false, minVersion: "TLSv1.3",
    ca: server.cert, rejectUnauthorized: true, timeout: 15000,
  }
  // Exercise both authentication directions without sending any wallet data.
  for (const credentials of [{}, { ...client, ca: client.cert }]) {
    const code = await new Promise((resolve) => {
      const probe = request({ ...options, ...credentials, path: "/api/v1/context" }, (r) => {
        r.resume()
        resolve("unexpected response")
      })
      probe.on("timeout", () => probe.destroy()).on("error", (e) => resolve(e.code)).end()
    })
    assert.match(code, /CERTIFICATE_REQUIRED|SELF_SIGNED_CERT|UNABLE_TO_VERIFY|CERT_UNTRUSTED/)
  }
  assert.equal(calls, 0)
  const sample = { method: "GET", url: "/api/v1/context", headers: {} }
  for (const path of ["jobs", "sign", "submit", "worker", "wallet/check", "context?next=x"]) {
    assert.equal(allowed({ ...sample, url: "/api/v1/" + path }, origin), false)
    assert.equal(allowed({ ...sample, method: "POST", url: "/api/v1/" + path,
      headers: { origin, "content-type": "application/json", "x-csrf-token": "test" } }, origin),
      path === "wallet/check")
  }
  assert.equal(allowed({ ...sample, headers: { origin: "https://sealdraw.vercel.app" } }, origin), false)
  console.log("PASS test-only mutual TLS, both untrusted peers refused, no job or signer routes")
  return async (req, res) => {
    try {
      if ("https://" + req.headers.host !== origin || !allowed(req, origin)) return deny(res, 403)
      const headers = copy(req.headers, ["content-type", "x-csrf-token", "idempotency-key"])
      headers.origin = origin
      const session = req.headers.cookie?.split(/;\s*/).find((c) => /^__Host-sd_session=[a-zA-Z0-9_-]{32,90}$/.test(c))
      if (session) headers.cookie = session
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 65536) return deny(res, 413)
        chunks.push(chunk)
      }
      const upstream = request({ ...options, ...client, method: req.method, path: req.url, headers }, (reply) => {
        const status = reply.statusCode
        if (!status || (status >= 300 && status < 400) || !reply.headers["content-type"]?.startsWith("application/json")) {
          reply.resume()
          return deny(res, 503)
        }
        res.writeHead(status, { ...copy(reply.headers, ["content-type", "x-csrf-token", "set-cookie", "retry-after"]),
          "cache-control": "no-store" })
        reply.on("error", () => res.destroy()).pipe(res)
      })
      upstream.on("error", () => deny(res, 503)).on("timeout", () => upstream.destroy())
      upstream.on("socket", (socket) => socket.once("secureConnect", () => {
        if (!socket.authorized || socket.getPeerCertificate().fingerprint256 !== serverPin)
          return upstream.destroy()
        upstream.end(size ? Buffer.concat(chunks) : undefined)
      }))
    } catch {
      deny(res, 503)
    }
  }
}
