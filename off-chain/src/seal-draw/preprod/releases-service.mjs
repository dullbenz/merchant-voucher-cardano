// Preprod participant API over independently pinned SealDraw releases
// (spec/seal-draw-v2.md). TEST-ADA only. No signer, no worker endpoints, no
// arbitrary CBOR submission; loopback only, behind the authenticated ingress.
// The pilot's own single-release entry (judge.mjs) is unchanged.
//
// Run from off-chain:
//   node --import tsx src/seal-draw/preprod/releases-service.mjs [disabled|exits|open]
// with SD_PROVIDER, SD_STATE, SEALDRAW_ROUTE_FILE, SD_WORKER_ADDRESS,
// SD_CURRENT_MANIFEST + SD_CURRENT_PIN (optional) and SD_LEGACY_RELEASES
// (see releases.mjs parseReleaseConfig). Writes need SD_APPROVE_PREPROD to
// list, comma-separated, the pin of every release that ends up served.
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createServer } from "node:http"
import { Readable } from "node:stream"
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { signedKeyHashes } from "@meshsdk/core"
import { origin } from "../../../../lace-hosting/routes.mjs"
import { createApp } from "../service/app.ts"
import { FileStore } from "../service/store.ts"
import { ApiError } from "../service/errors.ts"
import { EXIT_ACTIONS, legacyRefused } from "../service/manifest.ts"
import { keyOf } from "../chain/manifest.mjs"
import { addressBech32 } from "../adapters/common.mjs"
import { createArchiveReader } from "./archive.mjs"
import { createWalletHistory } from "./wallet-history.mjs"
import { ownerOnly } from "./connect.mjs"
import { ingress } from "./judge.mjs"
import { connectRuntime, requireCheck, submitTransport, verifyFinal } from "./runtime.mjs"
import { combinedWalletHistory, composeReleases, parseReleaseConfig, releaseSubmitter, resultsRouter } from "./releases.mjs"
import { parseHeartbeats, readHeartbeat, workerHealth } from "./worker-health.mjs"

export const MODES = Object.freeze(["disabled", "exits", "open"])

/**
 * Write mode for this launch. Anything but "disabled" needs every served pin
 * approved explicitly; an approved pin that is not served (for example a V2
 * that failed verification) changes nothing.
 */
export function serviceMode(env, requested = "disabled", servedPins) {
  requireCheck(MODES.includes(requested), "mode")
  requireCheck(!env.SD_WORKER_MNEMONIC_FILE, "scope")
  if (requested === "disabled") return requested
  const approved = new Set(String(env.SD_APPROVE_PREPROD ?? "").split(",").map(s => s.trim()).filter(Boolean))
  requireCheck(servedPins.length > 0 && servedPins.every(p => approved.has(p)), "approval")
  return requested
}

/**
 * Whether a stored intent may still be delivered: the global write mode, and
 * for an older release its phase. An older release never delivers a create.
 */
export function permittedFor(mode, composed, createGate = () => true) {
  return record => {
    if (mode === "disabled") return false
    if (mode === "exits" && !EXIT_ACTIONS.includes(record.action)) return false
    const legacy = composed.current?.manifest.id !== record.deploymentId
    if (legacy && legacyRefused(composed.legacyPhase(record.deploymentId)).includes(record.action)) return false
    // A create quoted while the worker was ready is still refused if it is not ready now.
    if (record.action === "create" && !createGate(record.deploymentId)) return false
    return composed.runtimes.has(record.deploymentId)
  }
}

/**
 * Worker readiness per served release (SD_WORKER_HEARTBEATS = `pin|path;…`).
 * `status(id)` is for display; `createGate(id)` opens a release's Create only
 * while its own worker is strictly online (fresh v2 heartbeat, running,
 * funded, not stalled). Older releases never create; nothing else is gated,
 * so a missing V2 worker never pauses the pilot or any exit.
 */
export function workerReadiness(composed, heartbeats, { read = readHeartbeat, now = () => Date.now() } = {}) {
  const pinOf = id => composed.runtimes.get(id)?.manifest.manifestDigest
  const health = (id, strict) => {
    const pin = pinOf(id), path = pin && heartbeats.get(pin)
    return path ? workerHealth(read(path), { pin, now: now(), strict }) : "unknown"
  }
  return {
    status: id => health(id, false),
    createGate: id => !!composed.current && id === composed.current.manifest.id && health(id, true) === "online",
  }
}

/** Every operator worker address: SD_WORKER_ADDRESSES (comma-separated) or the single SD_WORKER_ADDRESS. */
export function workerAddresses(env) {
  const list = String(env.SD_WORKER_ADDRESSES ?? env.SD_WORKER_ADDRESS ?? "").split(",").map(s => s.trim()).filter(Boolean)
  requireCheck(list.length > 0, "worker address")
  return list
}

/** Payment keys of every operational role across the composed releases; none may sign as a participant. */
export function operatorKeys(runtimes, workers) {
  const list = Array.isArray(workers) ? workers : [workers]
  const keys = new Set(list.map(a => keyOf(a, "worker address")))
  requireCheck(keys.size === list.length, "role overlap")
  let count = list.length
  for (const rt of runtimes.values()) {
    for (const a of [rt.manifest.bootstrapAddress, rt.manifest.drawReferenceAddress]) {
      keys.add(keyOf(a, "release role"))
      count++
    }
  }
  requireCheck(keys.size === count, "role overlap")
  return keys
}

/**
 * Loopback health for the host deployer (lace-hosting/deploy/host.mjs), which
 * holds no route key: GET /api/v1/context only, answered by the same app with
 * the public origin, exactly what any browser sees through the relay. Every
 * other method, path or query is 404. Bound to 127.0.0.1 and never proxied.
 */
export const HEALTH_PORT = 18794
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
  const config = parseReleaseConfig(env)
  const blueprintPath = resolve("../blueprint/plutus.json")
  const composed = await composeReleases({
    config,
    connect: r => connectRuntime({ envFile: env.SD_PROVIDER, manifestPath: r.manifestPath, digest: r.digest, blueprintPath }),
  })
  const servedPins = [...composed.runtimes.values()].map(rt => rt.manifest.manifestDigest)
  const mode = serviceMode(env, process.argv[2], servedPins)
  const roles = operatorKeys(composed.runtimes, workerAddresses(env))
  const readiness = workerReadiness(composed, parseHeartbeats(env.SD_WORKER_HEARTBEATS))

  const builder = {
    ...composed.builder,
    async build(req) {
      const { wallet } = req
      if ([wallet.changeHex, wallet.receiveHex].some(hex => roles.has(keyOf(addressBech32(hex), "participant"))))
        throw new ApiError("wrong_account", "Use a separate participant account in Lace.")
      return composed.builder.build(req)
    },
  }

  const state = env.SD_STATE
  ownerOnly(state)
  requireCheck(lstatSync(state).isDirectory(), "state")
  const lock = join(state, "api.lock")
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 })
  process.on("exit", () => unlinkSync(lock))
  // One journal for the service, named by every served pin, so a changed release set never reuses it.
  const journal = join(state, "releases-" + [...servedPins].sort().map(p => p.slice(0, 16)).join("-") + ".jsonl")
  const file = lstatSync(journal, { throwIfNoEntry: false })
  if (file) {
    requireCheck(file.isFile() && file.nlink === 1, "journal")
    ownerOnly(journal)
  }
  const store = FileStore.open(journal)
  const submitter = releaseSubmitter({
    store, runtimes: composed.runtimes, roles, verifyFinal, signedKeyHashes,
    send: mode === "disabled" ? null : submitTransport(env.SD_PROVIDER),
    permitted: permittedFor(mode, composed, readiness.createGate),
  })
  const histories = [...composed.runtimes.values()].map(rt => createWalletHistory({ provider: rt.provider, manifest: rt.manifest }))
  const api = createApp({
    chain: composed.chain, builder, store, submitter, clock: { nowMs: Date.now },
    config: { network: "preprod", origin, ...composed.appConfig },
    legacyPhase: composed.legacyPhase,
    writeMode: () => mode,
    // The current release's worker, for display. It gates only that release's Create.
    workerStatus: () => (composed.current ? readiness.status(composed.current.manifest.id) : "unknown"),
    createGate: readiness.createGate,
    walletHistory: combinedWalletHistory(histories),
    log: ({ route, status, ms, code }) => console.log(JSON.stringify({ route, status, ms, code })),
  })
  const results = resultsRouter(new Map([...composed.runtimes].map(([id, rt]) =>
    [id, createArchiveReader({ provider: rt.provider, manifest: rt.manifest })])))
  const server = ingress(readFileSync(env.SEALDRAW_ROUTE_FILE, "utf8").trim(), () => mode, api, results)
  server.on("error", () => process.exit(1))
  server.listen(18793, "127.0.0.1", () =>
    console.log(JSON.stringify({ mode, releases: composed.status.map(({ role, id, served, reason }) => ({ role, id, served, reason })) })))
  const health = healthServer(api)
  health.on("error", () => process.exit(1))
  health.listen(HEALTH_PORT, "127.0.0.1")
  const stop = () => { health.close(); server.close(async () => { await store.close(); process.exit(0) }) }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => { console.error("Release API stopped. Check identity, pins, provider, roles and state."); process.exitCode = 1 })
