// Local integration test only. Both peers are ephemeral loopback servers.
// No external target, operator credential, network submitter or signing service. Exercise the actual bridge.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { request } from "node:https"
import {
  privateIngress,
  participantBridge,
  transportConfig,
} from "../../src/seal-draw/preprod/private-transport.mjs"
import { join } from "node:path"

export function peer(folder, name) {
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      name + ".key",
      "-out",
      name + ".crt",
      "-days",
      "1",
      "-subj",
      "/CN=" + name,
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { cwd: folder, stdio: "ignore" },
  )
  const cert = readFileSync(join(folder, name + ".crt"))
  return { key: readFileSync(join(folder, name + ".key")), cert }
}

const fingerprint = (cert) => new X509Certificate(cert).fingerprint256.replaceAll(":", "").toLowerCase()

export async function testTransport(folder, origin, api, digest) {
  const client = peer(folder, "browser-helper")
  const server = peer(folder, "test-service")
  const until = Date.now() + 600_000
  function config(local, remote, cert, overrides = {}) {
    const pin = fingerprint(cert)
    return transportConfig(
      {
        SD_PEER_CERT: join(folder, remote + ".crt"),
        SD_PEER_SHA256: pin,
        SD_PAIR_CERT: join(folder, local + ".crt"),
        SD_PAIR_KEY: join(folder, local + ".key"),
        SD_PAIR_APPROVAL: [digest, pin, "open", until].join(":"),
        SD_PAIR_UNTIL_MS: String(until),
        VITE_SEALDRAW_MANIFEST_SHA256: digest,
        ...overrides,
      },
      "open",
    )
  }
  const sender = config("browser-helper", "test-service", server.cert)
  const receiver = config("test-service", "browser-helper", client.cert)
  for (const change of [
    { SD_PEER_SHA256: "0".repeat(64) },
    { SD_PAIR_APPROVAL: "" },
    { SD_PAIR_UNTIL_MS: String(until + 1) },
    { SD_PEER_CERT: join(folder, "browser-helper.crt"), SD_PEER_SHA256: fingerprint(client.cert) },
  ])
    assert.throws(() => config("browser-helper", "test-service", server.cert, change))
  let calls = 0
  const backend = privateIngress(
    receiver,
    (req, res) => {
      calls++
      return api(req, res)
    },
    origin,
  )
  await new Promise((resolve, reject) => backend.once("error", reject).listen(0, "127.0.0.1", resolve))
  const port = backend.address().port
  const options = {
    hostname: "127.0.0.1",
    port,
    agent: false,
    minVersion: "TLSv1.3",
    ca: server.cert,
    rejectUnauthorized: true,
    timeout: 5000,
  }
  // Exercise both authentication directions without sending any wallet data.
  for (const credentials of [{}, { ...client, ca: client.cert }]) {
    const code = await new Promise((resolve) => {
      const probe = request({ ...options, ...credentials, path: "/api/v1/context" }, (r) => {
        r.resume()
        resolve("unexpected response")
      })
      probe
        .on("timeout", () => probe.destroy())
        .on("error", (e) => resolve(e.code))
        .end()
    })
    assert.match(code, /CERTIFICATE_REQUIRED|SELF_SIGNED_CERT|UNABLE_TO_VERIFY|CERT_UNTRUSTED/)
  }
  // A trusted peer with a different run, release, origin or route must
  // never reach the participant API. Only the wallet-free context is probed.
  for (const [path, fields] of [
    ["/api/v1/context", { origin: "https://sealdraw.vercel.app" }],
    ["/api/v1/context", { "x-sd-mode": "disabled" }],
    ["/api/v1/context", { "x-sd-until": String(until - 1) }],
    ["/api/v1/context", { "x-sd-release": "0".repeat(64) }],
    ["/api/v1/jobs", {}],
    ["/api/v1/submit", {}],
  ]) {
    const headers = {
      origin,
      "x-sd-mode": "open",
      "x-sd-until": String(until),
      "x-sd-release": digest,
      ...fields,
    }
    const status = await new Promise((resolve, reject) => {
      const r = request({ ...options, ...client, path, headers }, (res) => {
        res.resume()
        resolve(res.statusCode)
      })
      r.on("timeout", () => r.destroy())
        .on("error", reject)
        .end()
    })
    assert.equal(status, 403)
  }
  assert.equal(calls, 0)

  console.log("PASS real participant adapter on loopback, mutual TLS rejects untrusted peers")
  return participantBridge(sender, origin, port, port)
}
