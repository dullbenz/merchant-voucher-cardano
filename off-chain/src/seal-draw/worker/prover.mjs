// Background chiavdf prover for the operator worker. Each draw has its own T
// (min(sale, W) × rate, up to 4.68e9 in production: hours on one core), so
// proofs run in child processes (vdf/prove_v3.py) and the poll loop only asks
// for their status. Proofs are keyed by transcript root and T: a proof can
// only ever serve the draw whose root it was made for.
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

const tOf = iterations => {
  const T = BigInt(iterations)
  if (T < 1n || T >= 1n << 40n) throw Error("iterations out of range")
  return T
}

export function createProver({
  dir, python = process.env.SD_PROVER_PYTHON || "python3", concurrency = 1, maxAttempts = 2,
  spawn = nodeSpawn, script = PROVE_V3, now = Date.now, log = () => {}, alive = proverAlive,
}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error("prover concurrency must be a positive integer")
  mkdirSync(dir, { recursive: true, mode: 0o700 })

  // A job is one (root, T); its key is "<root>-<T>", as in its file names.
  const keyOf = (root, T) => `${root}-${T}`
  const parts = key => { const [root, T] = key.split("-"); return { root, T: BigInt(T) } }
  const file = key => join(dir, `proof-${key}.json`)
  const cache = new Map() // key -> proof
  const running = new Map() // key -> { child?, pid, sinceMs, deadlineMs }
  const queue = new Map() // key -> deadlineMs
  const failures = new Map() // key -> { attempts, reason }
  const side = (key, ext) => file(key) + "." + ext
  const clear = key => { for (const ext of ["lock", "out", "err"]) rmSync(side(key, ext), { force: true }) }

  // Start-up: drop partial writes, adopt live provers, and settle the ones
  // that ended while no worker was watching.
  const LOCK = /^proof-([0-9a-f]{64}-[1-9][0-9]{0,12})\.json\.lock$/
  for (const f of readdirSync(dir)) if (f.endsWith(".partial")) unlinkSync(join(dir, f))
  for (const f of readdirSync(dir)) {
    const m = LOCK.exec(f)
    if (!m) continue
    let lock = null
    try { lock = JSON.parse(readFileSync(join(dir, f), "utf8")) } catch {}
    const key = m[1], { root } = parts(key)
    if (lock && alive(lock.pid, root)) {
      running.set(key, { pid: lock.pid, sinceMs: lock.sinceMs, deadlineMs: lock.deadlineMs, adopted: true })
      log("proof_adopted", { root, pid: lock.pid })
    } else if (lock) {
      running.set(key, { pid: lock.pid, sinceMs: lock.sinceMs, deadlineMs: lock.deadlineMs, adopted: true })
      finish(key, null)
    } else clear(key)
  }

  function load(key) {
    if (cache.has(key)) return cache.get(key)
    if (!existsSync(file(key))) return null
    const { root, T } = parts(key)
    try {
      const proof = checkProof(JSON.parse(readFileSync(file(key), "utf8")), root, T)
      cache.set(key, proof)
      return proof
    } catch {
      unlinkSync(file(key)) // corrupt or foreign: prove again
      return null
    }
  }

  function status(root, iterations) {
    if (!ROOT.test(root)) throw Error("root must be 32 bytes")
    const key = keyOf(root, tOf(iterations))
    poll()
    const proof = load(key)
    if (proof) return { state: "ready", proof }
    if (running.has(key)) return { state: "running", sinceMs: running.get(key).sinceMs }
    if (queue.has(key)) return { state: "queued" }
    const f = failures.get(key)
    if (f && f.attempts >= maxAttempts) return { state: "failed", reason: f.reason, attempts: f.attempts }
    return { state: "none" }
  }

  /** The child for `key` has ended (`code` null: an adopted child, exit status unknown). */
  function finish(key, code) {
    const r = running.get(key)
    running.delete(key)
    const { root, T } = parts(key)
    const read = ext => { try { return readFileSync(side(key, ext), "utf8") } catch { return "" } }
    const out = read("out"), err = read("err")
    try {
      if (code !== null && code !== 0) throw Error("prover exited with " + code + ": " + err.slice(-300))
      let answer
      try { answer = JSON.parse(out) } catch { throw Error("prover left no answer" + (err ? ": " + err.slice(-300) : "")) }
      const proof = checkProof(answer, root, T)
      const tmp = file(key) + ".partial"
      writeFileSync(tmp, JSON.stringify(proof), { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, file(key))
      cache.set(key, proof)
      log("proof_ready", { root, iterations: String(T), ms: now() - r.sinceMs })
    } catch (e) {
      const f = failures.get(key) ?? { attempts: 0 }
      failures.set(key, { attempts: f.attempts + 1, reason: e.message })
      log("proof_failed", { root, attempts: f.attempts + 1, reason: e.message })
      if (f.attempts + 1 < maxAttempts) queue.set(key, r.deadlineMs)
    }
    clear(key)
    pump()
  }

  /** An adopted child is watched by polling: when it is gone, its files are read. */
  function poll() {
    for (const [key, r] of running) if (r.adopted && !alive(r.pid, parts(key).root)) finish(key, null)
  }

  function start(key, deadlineMs) {
    clear(key)
    const { root, T } = parts(key)
    const out = openSync(side(key, "out"), "w", 0o600), err = openSync(side(key, "err"), "w", 0o600)
    let child
    try {
      // Detached, writing to files: it keeps running if the worker restarts.
      child = spawn(python, ["-B", script, root, String(T)], { stdio: ["ignore", out, err], detached: true })
    } finally { closeSync(out); closeSync(err) }
    let done = false
    const end = code => { if (!done) { done = true; finish(key, code) } }
    child.on("error", e => { writeFileSync(side(key, "err"), String(e?.message ?? e), { flag: "a" }); end(-1) })
    child.on("close", code => end(code))
    child.unref?.()
    const sinceMs = now()
    writeFileSync(side(key, "lock"), JSON.stringify({ pid: child.pid, sinceMs, deadlineMs: Number(deadlineMs) }), { mode: 0o600 })
    running.set(key, { child, pid: child.pid, sinceMs, deadlineMs })
    log("proof_started", { root, iterations: String(T), deadlineMs })
  }

  function pump() {
    while (running.size < concurrency && queue.size > 0) {
      const [key, deadlineMs] = [...queue].sort((a, b) => a[1] - b[1])[0]
      queue.delete(key)
      start(key, deadlineMs)
    }
  }

  return {
    status,
    /** Starts (or queues) the proof for `root` at T = `iterations` unless it is ready, running or has failed for good. */
    ensure(root, iterations, deadlineMs) {
      const s = status(root, iterations)
      if (s.state !== "none") return s
      queue.set(keyOf(root, tOf(iterations)), Number(deadlineMs))
      pump()
      return status(root, iterations)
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
      for (const [key, r] of running) {
        try { r.child ? r.child.kill("SIGTERM") : process.kill(r.pid, "SIGTERM") } catch {}
        running.delete(key)
        clear(key)
      }
    },
  }
}

/** A prover that answers synchronously from `prove(root, iterations)`. For tests and short-T tools only. */
export function syncProver(prove) {
  const cache = new Map()
  const ready = (root, iterations) => {
    const key = `${root}-${BigInt(iterations)}`
    if (!cache.has(key)) cache.set(key, prove(root, iterations))
    return { state: "ready", proof: cache.get(key) }
  }
  return { status: ready, ensure: ready, stop() {}, abort() {} }
}
