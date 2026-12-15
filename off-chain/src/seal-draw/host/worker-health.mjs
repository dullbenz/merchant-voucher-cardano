// Worker heartbeat format and health. A heartbeat is advisory for display,
// but it is also the gate for Create: no new draw is offered unless the
// release has a worker that is fresh, running, funded and not stuck following
// an unresolved hash.
import { lstatSync, readFileSync } from "node:fs"

export const FRESH_MS = 90_000
/** Following one unresolved hash longer than this means the worker cannot act. */
export const STALL_MS = 600_000
const HASH = /^[0-9a-f]{64}$/

/** Heartbeat record written by worker-service.mjs for the release `pin` (deployment `id`). */
export function heartbeatRecord({ pin, id, ms, running, funded, following = null, followingSince = null, proving = 0 }) {
  return { v: 3, pin, id, ms, running: running === true, funded: funded === true, following, followingSince, proving }
}

/**
 * Health of the release's worker from its parsed heartbeat:
 *   "online"  fresh, running, funded and not stalled
 *   "paused"  fresh but not running, unfunded or stalled
 *   "unknown" missing, stale, another release's or malformed
 * `strict` is kept for the Create gate's call site; both modes are the same now.
 */
export function workerHealth(status, { pin, now = Date.now(), strict: _strict = false }) {
  if (!status || typeof status !== "object" || status.v !== 3 || status.pin !== pin || !HASH.test(pin)) return "unknown"
  if (!Number.isSafeInteger(status.ms) || status.ms > now || now - status.ms >= FRESH_MS) return "unknown"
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
