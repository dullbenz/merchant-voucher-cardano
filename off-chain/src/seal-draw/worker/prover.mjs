// Background chiavdf prover for the operator worker. At the production
// T = 1.6e9 one proof takes about two hours on one core, so proofs run in
// child processes (vdf/prove_v3.py) and the poll loop only asks for their
// status. Proofs are keyed by transcript root and T: a proof can only ever
// serve the draw whose root it was made for.
//
// A proof survives a worker restart (every deploy restarts the worker): the
// child runs detached, writes its answer to `<proof>.out` (not a pipe to the
// worker) and is recorded in `<proof>.lock` with its PID. A new worker adopts
// a live child instead of starting another; when the child is gone it reads
// the answer from the file, checks it and keeps it as the finished proof. The
// worker unit must use KillMode=process so systemd leaves the child running
// (lace-hosting/deploy/host/sealdraw-worker.service).
//
// Queued proofs start in order of their settlement deadline (earliest first),
// at most `concurrency` at a time. A failed run is retried once (maxAttempts
// = 2), then reported as failed: the draw then refunds unless another worker
// settles it, which is the contract's timeout path.
import { spawn as nodeSpawn } from "node:child_process"
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
export const PROVE_V3 = resolve(here, "../../../vdf/prove_v3.py")
const ROOT = /^[0-9a-f]{64}$/

/** Shape check of a prover answer for `root` at `iterations`; throws on anything else. */
export function checkProof(proof, root, iterations) {
  const ok =
    proof && proof.root === root && BigInt(proof.iterations) === BigInt(iterations) &&
    /^[0-9a-f]{200}$/.test(proof.y_ser ?? "") && Array.isArray(proof.y) && Array.isArray(proof.pi) &&
    proof.hints && Array.isArray(proof.hints[1024]) && Array.isArray(proof.hints[264]) && Array.isArray(proof.chunks)
  if (!ok) throw Error("prover answer is not a V3 proof for this root and T")
  return proof
}

/**
 * Whether `pid` is still the prover for `root`. On Linux the command line must
 * name the root (a reused PID is not mistaken for it); elsewhere, whether the
 * PID is alive.
 */
export function proverAlive(pid, root) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(root) } catch (e) {
    if (e?.code !== "ENOENT" || existsSync("/proc/self")) return false
  }
  try { process.kill(pid, 0); return true } catch { return false }
}

export function createProver({
  dir, iterations, python = process.env.SD_PROVER_PYTHON || "python3", concurrency = 1, maxAttempts = 2,
  spawn = nodeSpawn, script = PROVE_V3, now = Date.now, log = () => {}, alive = proverAlive,
}) {
  const T = BigInt(iterations)
  if (T < 1n || T >= 1n << 40n) throw Error("iterations out of range")
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error("prover concurrency must be a positive integer")
  mkdirSync(dir, { recursive: true, mode: 0o700 })

  const file = root => join(dir, `proof-${root}-${T}.json`)
  const cache = new Map() // root -> proof
  const running = new Map() // root -> { child?, pid, sinceMs, deadlineMs }
  const queue = new Map() // root -> deadlineMs
  const failures = new Map() // root -> { attempts, reason }
  const side = (root, ext) => file(root) + "." + ext
  const clear = root => { for (const ext of ["lock", "out", "err"]) rmSync(side(root, ext), { force: true }) }

  // Start-up: drop partial writes, adopt live provers of this T, and settle
  // the ones that ended while no worker was watching.
  const LOCK = new RegExp(`^proof-([0-9a-f]{64})-${T}\\.json\\.lock$`)
  for (const f of readdirSync(dir)) if (f.endsWith(".partial")) unlinkSync(join(dir, f))
  for (const f of readdirSync(dir)) {
    const m = LOCK.exec(f)
    if (!m) continue
    let lock = null
    try { lock = JSON.parse(readFileSync(join(dir, f), "utf8")) } catch {}
    const root = m[1]
    if (lock && alive(lock.pid, root)) {
      running.set(root, { pid: lock.pid, sinceMs: lock.sinceMs, deadlineMs: lock.deadlineMs, adopted: true })
      log("proof_adopted", { root, pid: lock.pid })
    } else if (lock) {
      running.set(root, { pid: lock.pid, sinceMs: lock.sinceMs, deadlineMs: lock.deadlineMs, adopted: true })
      finish(root, null)
    } else clear(root)
  }

  function load(root) {
    if (cache.has(root)) return cache.get(root)
    if (!existsSync(file(root))) return null
    try {
      const proof = checkProof(JSON.parse(readFileSync(file(root), "utf8")), root, T)
      cache.set(root, proof)
      return proof
    } catch {
      unlinkSync(file(root)) // corrupt or foreign: prove again
      return null
    }
  }

  function status(root) {
    if (!ROOT.test(root)) throw Error("root must be 32 bytes")
    poll()
    const proof = load(root)
    if (proof) return { state: "ready", proof }
    if (running.has(root)) return { state: "running", sinceMs: running.get(root).sinceMs }
    if (queue.has(root)) return { state: "queued" }
    const f = failures.get(root)
    if (f && f.attempts >= maxAttempts) return { state: "failed", reason: f.reason, attempts: f.attempts }
    return { state: "none" }
  }

  /** The child for `root` has ended (`code` null: an adopted child, exit status unknown). */
  function finish(root, code) {
    const r = running.get(root)
    running.delete(root)
    const read = ext => { try { return readFileSync(side(root, ext), "utf8") } catch { return "" } }
    const out = read("out"), err = read("err")
    try {
      if (code !== null && code !== 0) throw Error("prover exited with " + code + ": " + err.slice(-300))
      let answer
      try { answer = JSON.parse(out) } catch { throw Error("prover left no answer" + (err ? ": " + err.slice(-300) : "")) }
      const proof = checkProof(answer, root, T)
      const tmp = file(root) + ".partial"
      writeFileSync(tmp, JSON.stringify(proof), { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, file(root))
      cache.set(root, proof)
      log("proof_ready", { root, ms: now() - r.sinceMs })
    } catch (e) {
      const f = failures.get(root) ?? { attempts: 0 }
      failures.set(root, { attempts: f.attempts + 1, reason: e.message })
      log("proof_failed", { root, attempts: f.attempts + 1, reason: e.message })
      if (f.attempts + 1 < maxAttempts) queue.set(root, r.deadlineMs)
    }
    clear(root)
    pump()
  }

  /** An adopted child is watched by polling: when it is gone, its files are read. */
  function poll() {
    for (const [root, r] of running) if (r.adopted && !alive(r.pid, root)) finish(root, null)
  }

  function start(root, deadlineMs) {
    clear(root)
    const out = openSync(side(root, "out"), "w", 0o600), err = openSync(side(root, "err"), "w", 0o600)
    let child
    try {
      // Detached, writing to files: it keeps running if the worker restarts.
      child = spawn(python, ["-B", script, root, String(T)], { stdio: ["ignore", out, err], detached: true })
    } finally { closeSync(out); closeSync(err) }
    let done = false
    const end = code => { if (!done) { done = true; finish(root, code) } }
    child.on("error", e => { writeFileSync(side(root, "err"), String(e?.message ?? e), { flag: "a" }); end(-1) })
    child.on("close", code => end(code))
    child.unref?.()
    const sinceMs = now()
    writeFileSync(side(root, "lock"), JSON.stringify({ pid: child.pid, sinceMs, deadlineMs: Number(deadlineMs) }), { mode: 0o600 })
    running.set(root, { child, pid: child.pid, sinceMs, deadlineMs })
    log("proof_started", { root, iterations: String(T), deadlineMs })
  }

  function pump() {
    while (running.size < concurrency && queue.size > 0) {
      const [root, deadlineMs] = [...queue].sort((a, b) => a[1] - b[1])[0]
      queue.delete(root)
      start(root, deadlineMs)
    }
  }

  return {
    status,
    /** Starts (or queues) the proof for `root` unless it is ready, running or has failed for good. */
    ensure(root, deadlineMs) {
      const s = status(root)
      if (s.state !== "none") return s
      queue.set(root, Number(deadlineMs))
      pump()
      return status(root)
    },
    /**
     * Stops scheduling (on shutdown). Running provers keep going: the next
     * worker adopts them. `abort()` kills them instead.
     */
    stop() {
      queue.clear()
    },
    abort() {
      queue.clear()
      for (const [root, r] of running) {
        try { r.child ? r.child.kill("SIGTERM") : process.kill(r.pid, "SIGTERM") } catch {}
        running.delete(root)
        clear(root)
      }
    },
    iterations: T,
  }
}

/** A prover that answers synchronously from `prove(root)`. For tests and short-T tools only. */
export function syncProver(prove) {
  const cache = new Map()
  const ready = root => {
    if (!cache.has(root)) cache.set(root, prove(root))
    return { state: "ready", proof: cache.get(root) }
  }
  return { status: ready, ensure: ready, stop() {}, abort() {} }
}
