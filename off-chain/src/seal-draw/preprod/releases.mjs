// Composition of one SealDraw service over independently pinned releases
// (TEST-ADA, Preprod only; spec/seal-draw-v2.md "Release identity and routing").
//
// Each release is connected and verified on its own: its manifest, pin,
// applied script family, setup record, deployment and reference-script
// carrier (runtime.mjs connectRuntime). A release that fails any of these is
// not composed at all; the others keep serving. In particular a missing or
// bad current (V2) pin disables V2 only: the pilot keeps every exit, its
// settlement, fills of placed orders, its history and any in-flight intent.
//
// Nothing here trusts the browser or replaces its review: the browser still
// reviews every quote against its own build-time pins.
import { createReleaseBuilder, createReleaseReader } from "../adapters/releases.mjs"
import { archiveRoute } from "./archive-route.mjs"
import { refuse } from "../../../../lace-hosting/routes.mjs"

const HEX64 = /^[0-9a-f]{64}$/
export const LEGACY_PHASES = Object.freeze(["drain", "recovery"])

/**
 * Launch-time release configuration from the environment.
 *
 *   SD_CURRENT_MANIFEST, SD_CURRENT_PIN   the current release (V2), optional
 *   SD_LEGACY_RELEASES                    "manifestPath|pin|phase" entries joined by ";"
 *
 * A current release with a missing or malformed pin or path is disabled, not
 * guessed. An older release with a malformed pin or path is disabled the same
 * way. An older release's phase must be written out ("drain" or "recovery"):
 * it decides whether new orders are taken, so a missing or misspelt phase stops
 * the launch instead of defaulting. Repeated pins, or no usable release at all,
 * also stop the launch.
 */
export function parseReleaseConfig(env) {
  const out = { current: null, legacy: [], disabled: [] }
  const path = env.SD_CURRENT_MANIFEST, pin = env.SD_CURRENT_PIN
  if (path === undefined && pin === undefined) out.disabled.push({ role: "current", reason: "not configured" })
  else if (typeof path !== "string" || path === "" || typeof pin !== "string" || !HEX64.test(pin))
    out.disabled.push({ role: "current", reason: "missing or malformed pin or manifest path" })
  else out.current = { manifestPath: path, digest: pin }

  for (const entry of String(env.SD_LEGACY_RELEASES ?? "").split(";").map(s => s.trim()).filter(Boolean)) {
    const parts = entry.split("|")
    if (parts.length !== 3) throw Error("SD_LEGACY_RELEASES: each entry is manifestPath|pin|phase")
    const [manifestPath, digest, phase] = parts.map(s => s.trim())
    if (!LEGACY_PHASES.includes(phase)) throw Error("SD_LEGACY_RELEASES: phase must be drain or recovery")
    if (manifestPath === "" || !HEX64.test(digest)) {
      out.disabled.push({ role: "legacy", reason: "missing or malformed pin or manifest path" })
      continue
    }
    out.legacy.push({ manifestPath, digest, phase })
  }
  const pins = [out.current?.digest, ...out.legacy.map(l => l.digest)].filter(Boolean)
  if (new Set(pins).size !== pins.length) throw Error("a release pin is configured twice")
  if (pins.length === 0) throw Error("no release is configured with a valid pin")
  return out
}

/** A failure reason safe to log: never a provider URL, key or path. */
export function safeReason(e) {
  const m = String(e?.message ?? e)
  return /https?:|key|token|secret|\/|\\/i.test(m) ? "verification failed" : m.slice(0, 120)
}

/**
 * Connects every configured release independently and composes the service
 * ports. `connect({ manifestPath, digest })` is runtime.mjs connectRuntime
 * bound to the provider and blueprint (injected so this is testable offline).
 * Throws only when no release could be verified.
 */
export async function composeReleases({ config, connect }) {
  const status = config.disabled.map(d => ({ ...d, served: false }))
  async function attempt(role, r) {
    try {
      const rt = await connect(r)
      if (rt?.manifest?.manifestDigest !== r.digest || rt.dep?.manifestDigest !== r.digest) throw Error("release digest")
      status.push({ role, id: rt.manifest.id, digest: r.digest, served: true })
      return rt
    } catch (e) {
      status.push({ role, digest: r.digest, served: false, reason: safeReason(e) })
      return null
    }
  }
  const current = config.current ? await attempt("current", config.current) : null
  const legacy = []
  for (const r of config.legacy) {
    const rt = await attempt("legacy", r)
    if (rt) legacy.push({ ...r, runtime: rt })
  }
  if (!current && legacy.length === 0) throw Error("no release could be verified")

  const runtimes = new Map()
  for (const rt of [current, ...legacy.map(l => l.runtime)].filter(Boolean)) {
    if (runtimes.has(rt.manifest.id)) throw Error("two releases share an id")
    runtimes.set(rt.manifest.id, rt)
  }
  const chain = createReleaseReader({ current: current?.chain ?? null, legacy: legacy.map(l => l.runtime.chain) })
  const builder = createReleaseBuilder([...runtimes.values()].map(rt => ({ manifest: rt.manifest, builder: rt.builder })))
  const phases = new Map(legacy.map(l => [l.runtime.manifest.id, l.phase]))
  return {
    chain,
    builder,
    runtimes,
    current,
    status,
    // A disabled current release has no pin in the service: nothing is served as current.
    appConfig: {
      ...(current ? { manifestDigest: config.current.digest } : {}),
      legacyManifestDigests: legacy.map(l => l.digest),
    },
    // An ID this service did not compose as an older release gets the most restrictive phase.
    legacyPhase: id => phases.get(id) ?? "recovery",
  }
}

/**
 * The final pre-submission check for a stored intent, routed to the runtime of
 * the release the intent was quoted for. A release that is not composed, a
 * mismatched record or any failed check is a rejection, never a fallback.
 */
export function releaseSubmitter({ store, runtimes, send, roles, verifyFinal, signedKeyHashes, permitted }) {
  return {
    async submit(cbor, hash) {
      try {
        if (!send) throw Error("disabled")
        const record = await store.read(v => v.intentByTx(hash))
        const rt = record ? runtimes.get(record.deploymentId) : null
        if (!rt || record.bodyHash !== hash || record.manifestDigest !== undefined && record.manifestDigest !== rt.manifest.manifestDigest)
          throw Error("intent")
        const signers = await signedKeyHashes(cbor)
        if (signers.length === 0 || signers.some(k => roles.has(k))) throw Error("role")
        await verifyFinal(rt, cbor, hash)
        if (!permitted(record)) throw Error("paused")
      } catch {
        return { kind: "rejected", reason: "Final checks failed before submission." }
      }
      return send(cbor, hash)
    },
  }
}

/** Every draw ID a release lists, walked to the last page; a repeated cursor is an error, not a stop. */
export async function allDrawIds(reader, deploymentId, maxPages = 1000) {
  const ids = [], seen = new Set()
  let cursor
  for (let page = 0; page < maxPages; page++) {
    const r = await reader.listDraws({ deploymentId, ...(cursor !== undefined && { cursor }) })
    for (const it of r.items) {
      if (it?.deploymentId !== undefined && it.deploymentId !== deploymentId) throw Error("draw of another release")
      ids.push(it.id)
    }
    if (!r.nextCursor) return ids
    if (seen.has(r.nextCursor)) throw Error("repeated draw cursor")
    seen.add(r.nextCursor)
    cursor = r.nextCursor
  }
  throw Error("draw list did not end")
}

/**
 * One worker per composed release, each over its own reader, builder and
 * evaluator (worker.mjs createWorker). The pilot's worker keeps filling placed
 * orders, contributing and settling whether or not V2 is composed; workers
 * never create draws or place orders.
 */
export function releaseWorkers({ runtimes, makeWorker }) {
  const out = new Map()
  for (const [id, rt] of runtimes) out.set(id, { reader: rt.chain, worker: makeWorker(rt) })
  return out
}

/** One pass over every release's draws. A failing release or draw is reported and skipped; the rest still run. */
export async function workerTick(workers, nowMs) {
  const results = []
  for (const [deploymentId, { reader, worker }] of workers) {
    let ids
    try {
      ids = await allDrawIds(reader, deploymentId)
    } catch (e) {
      results.push({ deploymentId, job: "stopped", reason: "draw list unavailable: " + safeReason(e) })
      continue
    }
    for (const drawId of ids) {
      try {
        results.push({ deploymentId, drawId, ...(await worker.runStep(drawId, nowMs)) })
      } catch (e) {
        results.push({ deploymentId, drawId, job: "stopped", reason: safeReason(e) })
      }
    }
  }
  return results
}

/** GET /api/v1/results for every composed release, by its deploymentId. */
export function resultsRouter(readers) {
  const routes = new Map([...readers].map(([id, reader]) => [id, archiveRoute(reader, id)]))
  return async (url, res) => {
    const id = new URL(url, "http://localhost").searchParams.getAll("deploymentId")
    const route = id.length === 1 ? routes.get(id[0]) : undefined
    return route ? route(url, res) : refuse(res, 404)
  }
}

/**
 * Wallet history across releases. Each release's history is read on its own;
 * one unavailable release makes the merged view "partial", never silently
 * complete, and more rows than one page shows is "partial" as well.
 */
export function combinedWalletHistory(histories, limit = 100) {
  return async addressesHex => {
    const parts = await Promise.allSettled(histories.map(h => h(addressesHex)))
    const ok = parts.filter(p => p.status === "fulfilled").map(p => p.value)
    const rows = ok.flatMap(p => p.rows).sort((a, b) => b.confirmedAt.localeCompare(a.confirmedAt))
    const states = ok.map(p => p.state)
    const state =
      ok.length === 0 ? "unavailable"
      : ok.length < parts.length || rows.length > limit || states.some(s => s !== "ready") ?
        (states.every(s => s === "loading") && ok.length === parts.length ? "loading" : "partial")
      : "ready"
    return { state, rows: rows.slice(0, limit) }
  }
}
