// Worker heartbeat format and health (spec/seal-draw-v2.md, "Operator
// workers"). A heartbeat is advisory for display, but it is also the gate for
// a release's Create: no new draw is offered unless that release has a worker
// that is fresh, running, funded and not stuck following an unresolved hash.
import { lstatSync, readFileSync } from "node:fs"

export const FRESH_MS = 90_000
/** Following one unresolved hash longer than this means the worker cannot act. */
export const STALL_MS = 600_000
const HASH = /^[0-9a-f]{64}$/

/**
 * Heartbeat record written by judge-worker.mjs. `v: 2` adds what readiness
 * needs; the pilot's earlier `{pin, ms, running}` stays readable.
 */
export function heartbeatRecord({ pin, release, ms, running, funded, following = null, followingSince = null }) {
  return { v: 2, pin, release, ms, running: running === true, funded: funded === true, following, followingSince }
}

/**
 * Health of one release's worker from its parsed heartbeat:
 *   "online"  fresh, running, and (v2) funded and not stalled
 *   "paused"  fresh but not running, unfunded or stalled
 *   "unknown" missing, stale, foreign pin or malformed
 * `strict` (used for the Create gate) refuses the old format, which cannot
 * report funding or stalls.
 */
export function workerHealth(status, { pin, now = Date.now(), strict = false }) {
  if (!status || typeof status !== "object" || status.pin !== pin || !HASH.test(pin)) return "unknown"
  if (!Number.isSafeInteger(status.ms) || status.ms > now || now - status.ms >= FRESH_MS) return "unknown"
  if (status.v !== 2) return strict ? "unknown" : status.running === true ? "online" : "paused"
  if (status.running !== true || status.funded !== true) return "paused"
  if (status.following != null) {
    if (!HASH.test(status.following) || !Number.isSafeInteger(status.followingSince)) return "unknown"
    if (now - status.followingSince > STALL_MS) return "paused"
  }
  return "online"
}

/** Reads a heartbeat file: a small regular file not writable by group or others. */
export function readHeartbeat(path) {
  try {
    const file = lstatSync(path)
    if (!file.isFile() || file.size > 512 || (file.mode & 0o022)) return null
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}

/** `pin|path;pin|path`: one heartbeat file per release worker. */
export function parseHeartbeats(value) {
  const map = new Map()
  for (const entry of String(value ?? "").split(";").map(s => s.trim()).filter(Boolean)) {
    const [pin, path, ...rest] = entry.split("|")
    if (rest.length || !HASH.test(pin ?? "") || !path?.startsWith("/")) throw Error("worker heartbeat entry must be <pin>|<absolute path>")
    if (map.has(pin)) throw Error("worker heartbeat pin repeated")
    map.set(pin, path)
  }
  return map
}
