// No external endpoint or on-chain identity. Exercise the disabled transport
// with the real browser launcher and only a synthetic nonce on the other end.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes, X509Certificate } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { request } from "node:https"
import { createServer, connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { peer } from "./test-transport.mjs"
import {
  loopback,
  privateIngress,
  transportConfig,
  participantOrigin,
  forwardPort,
  ingressPort,
} from "../../src/seal-draw/preprod/private-transport.mjs"

process.umask(0o077)
const folder = mkdtempSync(join(tmpdir(), "sealdraw-participant-test-"))
const digest = randomBytes(32).toString("hex")
const nonce = randomBytes(24).toString("hex")
const until = Date.now() + 120000
function env(local, remote, other) {
  return {
    VITE_SEALDRAW_MANIFEST_SHA256: digest,
    SD_PAIR_UNTIL_MS: String(until),
    SD_PAIR_KEY: join(folder, local + ".key"),
    SD_PAIR_CERT: join(folder, local + ".crt"),
    SD_PEER_CERT: join(folder, remote + ".crt"),
    SD_PEER_SHA256: new X509Certificate(other.cert).fingerprint256.replaceAll(":", "").toLowerCase(),
  }
}
let backend, forward, child
const sockets = new Set()
let calls = 0
async function bind(server, port) {
  server.listen(port, loopback)
  await once(server, "listening")
}
try {
  const client = peer(folder, "helper"),
    operator = peer(folder, "server"),
    web = peer(folder, "browser")
  const config = transportConfig(env("server", "helper", client), "disabled")
  backend = privateIngress(config, async (req, res) => {
    calls++
    assert.equal(req.url, "/api/v1/context")
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ nonce }))
  })
  await bind(backend, ingressPort)
  // No SSH process or production target. Simulate the transport on loopback only.
  forward = createServer((socket) => {
    const target = connect(ingressPort, loopback)
    sockets.add(socket)
    sockets.add(target)
    socket.on("error", () => target.destroy())
    target.on("error", () => socket.destroy())
    socket.pipe(target).pipe(socket)
  })
  await bind(forward, forwardPort)
  const dir = join(folder, "web")
  mkdirSync(join(dir, "assets"), { recursive: true })
  writeFileSync(join(dir, "index.html"), '<script src="/assets/local.js"></script>')
  writeFileSync(join(dir, "assets/local.js"), "// transport test only " + digest)
  const browser = fileURLToPath(
    new URL("../../src/seal-draw/preprod/participant-browser.mjs", import.meta.url),
  )
  child = spawn(process.execPath, [browser, "disabled"], {
    env: {
      ...env("helper", "server", operator),
      SD_WEB_DIST: dir,
      SD_TLS_KEY: join(folder, "browser.key"),
      SD_TLS_CERT: join(folder, "browser.crt"),
    },
    stdio: ["ignore", "pipe", "inherit"],
  })
  const ready = await Promise.race([once(child.stdout, "data"), once(child, "exit")])
  assert.equal(String(ready[0]).trim(), participantOrigin + " disabled")
  function query(path, method = "GET", headers = {}) {
    return new Promise((resolve, reject) => {
      const r = request(
        participantOrigin + path,
        {
          ca: web.cert,
          agent: false,
          method,
          signal: AbortSignal.timeout(5000),
          headers: { origin: participantOrigin, ...headers },
        },
        (res) => {
          const data = []
          res.on("data", (x) => data.push(x))
          res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(data).toString() }))
        },
      )
      r.on("error", reject).end(method === "POST" ? "{}" : undefined)
    })
  }
  const json = { "content-type": "application/json", "x-csrf-token": "test", "idempotency-key": "test" }
  assert.equal((await query("/")).status, 200)
  const ctx = await query("/api/v1/context")
  assert.equal(ctx.status, 200)
  assert.equal(JSON.parse(ctx.body).nonce, nonce)
  assert.equal((await query("/api/v1/context", "GET", { origin: "https://sealdraw.vercel.app" })).status, 403)
  for (const path of [
    "intents",
    "intents/00000000-0000-4000-8000-000000000000/witness",
    "jobs",
    "sign",
    "submit",
  ])
    assert.equal((await query("/api/v1/" + path, "POST", json)).status, 403)
  assert.equal(calls, 1)
  console.log(
    "PASS disabled browser and API with trusted test TLS, one nonce, six refusals, no wallet or chain",
  )
} finally {
  if (child?.pid && child.exitCode === null) {
    const stopped = once(child, "exit")
    child.kill("SIGTERM")
    await stopped
  }
  for (const socket of sockets) socket.destroy()
  for (const server of [forward, backend])
    if (server?.listening) await new Promise((resolve) => server.close(resolve))
  rmSync(folder, { recursive: true, force: true })
}
