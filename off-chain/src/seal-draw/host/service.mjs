// SealDraw participant API for one pinned V3 release, on the network its
// deployment record names. No signer, no worker endpoints, no arbitrary CBOR
// submission; loopback only, behind the authenticated ingress.
//
// Run from off-chain:
//   node --import tsx src/seal-draw/host/service.mjs [disabled|exits|open]
// with SD_PROVIDER (owner-only provider env), SD_MANIFEST + SD_PIN (the
// deployment record and its public manifest digest), SD_STATE,
// SEALDRAW_ROUTE_FILE, SD_WORKER_ADDRESS and SD_WORKER_HEARTBEAT. Writes need
// SD_APPROVE equal to SD_PIN.
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createServer } from "node:http"
import { Readable } from "node:stream"
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { signedKeyHashes } from "@meshsdk/core"
import { allowed, authenticate, intentKey, origin, readOnly, receive, refuse } from "../../../../lace-hosting/routes.mjs"
import { createApp } from "../service/app.ts"
import { FileStore } from "../service/store.ts"
import { ApiError } from "../service/errors.ts"
import { EXIT_ACTIONS } from "../service/manifest.ts"
import { keyOf } from "../chain/manifest.mjs"
import { addressBech32 } from "../adapters/common.mjs"
import { createArchiveReader } from "./archive.mjs"
import { archiveRoute } from "./archive-route.mjs"
import { createWalletHistory } from "./wallet-history.mjs"
import { ownerOnly } from "./connect.mjs"
import { connectRuntime, requireCheck, submitTransport, verifyFinal } from "./runtime.mjs"
import { readHeartbeat, workerHealth } from "./worker-health.mjs"

/** `send`, then `done()` whatever the outcome: cached live reads are dropped after every submission. */
export const afterSend = (send, done) => async (...args) => {
  try {
    return await send(...args)
  } finally {
    done()
  }
}

export const MODES = Object.freeze(["disabled", "exits", "open"])

/** Write mode for this launch. Anything but "disabled" needs the served pin approved explicitly. */
export function serviceMode(env, requested = "disabled", pin) {
  requireCheck(MODES.includes(requested), "mode")
  requireCheck(!env.SD_WORKER_MNEMONIC_FILE, "scope")
  if (requested === "disabled") return requested
  requireCheck(/^[0-9a-f]{64}$/.test(pin ?? "") && env.SD_APPROVE === pin, "approval")
  return requested
}

/** Whether a stored intent may still be delivered under the write mode and the worker gate. */
export function permittedFor(mode, deploymentId, createGate = () => true) {
  return record => {
    if (mode === "disabled") return false
    if (mode === "exits" && !EXIT_ACTIONS.includes(record.action)) return false
    // A create quoted while the worker was ready is still refused if it is not ready now.
    if (record.action === "create" && !createGate()) return false
    return record.deploymentId === deploymentId
  }
}

/**
 * Worker readiness from its heartbeat. `status()` is for display;
 * `createGate()` opens Create only while the worker is strictly online
 * (fresh heartbeat, running, funded, not stalled). Nothing else is gated:
 * orders, fills by anyone, settlement and every exit go on without it.
 */
export function workerReadiness(pin, path, { read = readHeartbeat, now = () => Date.now() } = {}) {
  const health = strict => (path ? workerHealth(read(path), { pin, now: now(), strict }) : "unknown")
  return { status: () => health(false), createGate: () => health(true) === "online" }
}

/** Payment keys of every operational role; none may sign as a participant. */
export function operatorKeys(manifest, net, workers) {
  const addresses = [...workers, manifest.bootstrapAddress, manifest.referenceAddress]
  const keys = new Set(addresses.map(a => keyOf(a, "operator address", net)))
  requireCheck(keys.size === addresses.length, "role overlap")
  return keys
}

/** Every operator worker address: SD_WORKER_ADDRESSES (comma-separated) or the single SD_WORKER_ADDRESS. */
export function workerAddresses(env) {
  const list = String(env.SD_WORKER_ADDRESSES ?? env.SD_WORKER_ADDRESS ?? "").split(",").map(s => s.trim()).filter(Boolean)
  requireCheck(list.length > 0, "worker address")
  return list
}

/** The final pre-submission check for a stored intent of this release; any failure is a rejection. */
export function finalSubmitter({ store, runtime, send, roles, verify = verifyFinal, signers = signedKeyHashes, permitted }) {
  return {
    async submit(cbor, hash) {
      try {
        if (!send) throw Error("disabled")
        const record = await store.read(v => v.intentByTx(hash))
        if (!record || record.bodyHash !== hash || (record.manifestDigest !== undefined && record.manifestDigest !== runtime.manifest.manifestDigest))
          throw Error("intent")
        const keys = await signers(cbor)
        if (keys.length === 0 || keys.some(k => roles.has(k))) throw Error("role")
        await verify(runtime, cbor, hash)
        if (!permitted(record)) throw Error("paused")
      } catch {
        return { kind: "rejected", reason: "Final checks failed before submission." }
      }
      return send(cbor, hash)
    },
  }
}

/**
 * The authenticated ingress the public relay forwards to: only the API's
 * allowed routes, each signed with the route key, from the product origin.
 * Writes need an idempotency key and a write mode other than disabled.
 */
export function ingress(secret, getMode, api, results) {
  requireCheck(/^[a-f0-9]{64}$/.test(secret), "route")
  const valid = authenticate(secret)
  const server = createServer(async (req, res) => {
    try {
      const method = req.method
      const path = req.url.split("?")[0]
      if (!allowed(method, path) || new URL(req.url, origin).pathname !== path) return refuse(res, 404)
      if (!req.headers["x-sealdraw-route"]) return refuse(res, 401)
      const body = await receive(req)
      if (!valid(method, req.url, req.headers, body)) return refuse(res, 401)
      if (req.headers.origin !== origin) return refuse(res, 403)
      if (!readOnly(method, path) && method === "POST" &&
          (getMode() === "disabled" || !intentKey(req.headers["idempotency-key"]))) return refuse(res, 403)
      if (method === "GET" && path === "/api/v1/results") return results ? await results(req.url, res) : refuse(res, 404)
      const request = Object.assign(Readable.from([body]), { headers: req.headers, method, url: req.url, socket: req.socket })
      await api(request, res)
    } catch {
      if (!res.headersSent) refuse(res, 503)
      else res.destroy()
    }
  })
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  return server
}

/** GET /api/v1/results for this release's deploymentId only. */
export function resultsRouter(reader, deploymentId) {
  const route = archiveRoute(reader, deploymentId)
  return async (url, res) => {
    const id = new URL(url, "http://localhost").searchParams.getAll("deploymentId")
    return id.length === 1 && id[0] === deploymentId ? route(url, res) : refuse(res, 404)
  }
}

/**
 * Loopback health for the host deployer (lace-hosting/deploy/host.mjs), which
 * holds no route key: GET /api/v1/context only, answered by the same app with
 * the public origin, exactly what any browser sees through the relay. Every
 * other method, path or query is 404. Bound to 127.0.0.1 and never proxied.
 */
export const HEALTH_PORT = 18794
export const INGRESS_PORT = 18793
// Optional overrides (SD_INGRESS_PORT, SD_HEALTH_PORT) for a staging
// instance beside a running one; loopback only, distinct, 1024-65535.
export function portsOf(env) {
  const one = (v, d) => {
    if (v === undefined || v === "") return d
    requireCheck(/^[0-9]{4,5}$/.test(v) && Number(v) >= 1024 && Number(v) <= 65535, "port")
    return Number(v)
  }
  const ingress = one(env.SD_INGRESS_PORT, INGRESS_PORT), health = one(env.SD_HEALTH_PORT, HEALTH_PORT)
  requireCheck(ingress !== health, "port")
  return { ingress, health }
}
export function healthServer(api) {
  return createServer(async (req, res) => {
    try {
      if (req.method !== "GET" || req.url !== "/api/v1/context") {
        res.writeHead(404, { "Cache-Control": "no-store", "Content-Type": "application/json" })
        return res.end(JSON.stringify({ code: "unavailable" }))
      }
      const request = Object.assign(Readable.from([Buffer.alloc(0)]), {
        headers: { origin, accept: "application/json" }, method: "GET", url: "/api/v1/context", socket: req.socket,
      })
      await api(request, res)
    } catch {
      if (!res.headersSent) { res.writeHead(503, { "Content-Type": "application/json" }); res.end(JSON.stringify({ code: "chain_unavailable" })) }
      else res.destroy()
    }
  })
}

async function main() {
  process.umask(0o077)
  requireCheck(process.argv.length <= 3, "arguments")
  const env = process.env
  const pin = env.SD_PIN
  const ports = portsOf(env)
  requireCheck(/^[0-9a-f]{64}$/.test(pin ?? ""), "pin")
  const runtime = await connectRuntime({
    envFile: env.SD_PROVIDER, manifestPath: env.SD_MANIFEST, digest: pin, blueprintPath: resolve("../blueprint/plutus.json"),
    cache: true,
  })
  const { manifest, net } = runtime
  const mode = serviceMode(env, process.argv[2], pin)
  const roles = operatorKeys(manifest, net, workerAddresses(env))
  const readiness = workerReadiness(pin, env.SD_WORKER_HEARTBEAT)

  const builder = {
    ...runtime.builder,
    async build(req) {
      const { wallet } = req
      if ([wallet.changeHex, wallet.receiveHex].some(hex => roles.has(keyOf(addressBech32(hex), "participant", net))))
        throw new ApiError("wrong_account", "Use a separate participant account in your wallet.")
      return runtime.builder.build(req)
    },
  }

  const state = env.SD_STATE
  ownerOnly(state)
  requireCheck(lstatSync(state).isDirectory(), "state")
  const lock = join(state, "api.lock")
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 })
  process.on("exit", () => unlinkSync(lock))
  // One journal per release, so another release never reuses it.
  const journal = join(state, "service-" + pin.slice(0, 16) + ".jsonl")
  const file = lstatSync(journal, { throwIfNoEntry: false })
  if (file) {
    requireCheck(file.isFile() && file.nlink === 1, "journal")
    ownerOnly(journal)
  }
  const store = FileStore.open(journal)
  const submitter = finalSubmitter({
    store, runtime, roles,
    send: mode === "disabled" ? null : afterSend(submitTransport(env.SD_PROVIDER, net.name), () => runtime.provider.invalidate?.()),
    permitted: permittedFor(mode, manifest.id, readiness.createGate),
  })
  const api = createApp({
    chain: runtime.chain, builder, store, submitter, clock: { nowMs: Date.now },
    config: { network: net.name, origin, manifestDigest: pin },
    writeMode: () => mode,
    workerStatus: readiness.status,
    createGate: () => readiness.createGate(),
    walletHistory: createWalletHistory({ provider: runtime.provider, manifest }),
    log: ({ route, status, ms, code }) => console.log(JSON.stringify({ route, status, ms, code })),
  })
  const results = resultsRouter(createArchiveReader({ provider: runtime.provider, manifest }), manifest.id)
  const server = ingress(readFileSync(env.SEALDRAW_ROUTE_FILE, "utf8").trim(), () => mode, api, results)
  server.on("error", () => process.exit(1))
  server.listen(ports.ingress, "127.0.0.1", () => console.log(JSON.stringify({ mode, network: net.name, id: manifest.id })))
  const health = healthServer(api)
  health.on("error", () => process.exit(1))
  health.listen(ports.health, "127.0.0.1")
  const stop = () => { health.close(); server.close(async () => { await store.close(); process.exit(0) }) }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(e => {
    // Only a fixed short check label (requireCheck) is printed, never other error text.
    const label = /^[a-z][a-z _-]{0,39}$/.test(e?.message ?? "") ? " Failed check: " + e.message + "." : ""
    console.error("SealDraw API stopped. Check identity, pin, provider, roles and state." + label); process.exitCode = 1
  })
