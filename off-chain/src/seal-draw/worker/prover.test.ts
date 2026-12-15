// Background prover: child processes are faked, so these run without chiavdf.
import { describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { setTimeout as wait } from "node:timers/promises"
import { EventEmitter } from "node:events"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createProver, checkProof } from "./prover.mjs"

// A root whose chiavdf hint search is quick (about a second at T = 1000).
const FAST = "5a".repeat(32)
const R1 = "11".repeat(32), R2 = "22".repeat(32), R3 = "33".repeat(32)
const proofFor = (root: string, t = 1000) => ({ root, iterations: String(t), y_ser: "ab".repeat(100), y: ["1", "2"], pi: ["3", "4"], d: "5", ell: "7", hints: { 1024: [], 264: [] }, chunks: [] })

// The fake child writes its answer where the real one would: `<proof>.out`
// (its stdout is a file, not a pipe, so it survives a worker restart).
function fakeSpawn(dir: string) {
  const children: any[] = []
  let pid = 1000
  const spawn = (_py: string, args: string[], opts: any) => {
    const child: any = new EventEmitter()
    child.root = args[2]
    child.T = args[3]
    child.pid = ++pid
    child.opts = opts
    child.killed = false
    child.kill = () => { child.killed = true }
    const side = (ext: string) => join(dir, `proof-${child.root}-${child.T}.json.${ext}`)
    child.succeed = (proof = proofFor(child.root, Number(child.T))) => { writeFileSync(side("out"), JSON.stringify(proof)); child.emit("close", 0) }
    child.fail = (msg = "boom") => { writeFileSync(side("err"), msg); child.emit("close", 1) }
    children.push(child)
    return child
  }
  return { spawn, children }
}

const chia = spawnSync(process.env.SD_PROVER_PYTHON || "python3", ["-c", "import chiavdf"]).status === 0
const dir = () => mkdtempSync(join(tmpdir(), "sd-prover-"))

describe("background prover", () => {
  it("runs in a child process, persists the proof owner-only, and reuses it after a restart", () => {
    const d = dir(), f = fakeSpawn(d)
    const p = createProver({ dir: d, iterations: 1000, spawn: f.spawn })
    expect(p.ensure(R1, 10).state).toBe("running")
    expect(p.ensure(R1, 10).state).toBe("running")
    expect(f.children).toHaveLength(1)
    expect([f.children[0].root, f.children[0].T]).toEqual([R1, "1000"])
    f.children[0].succeed()
    const ready = p.status(R1)
    expect(ready.state).toBe("ready")
    const file = join(d, `proof-${R1}-1000.json`)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    // A new process finds the proof and never starts a prover.
    const g = fakeSpawn(d)
    const again = createProver({ dir: d, iterations: 1000, spawn: g.spawn })
    expect(again.ensure(R1, 10).state).toBe("ready")
    expect(g.children).toHaveLength(0)
    // The same root at another T is another proof.
    const other = createProver({ dir: d, iterations: 2000, spawn: g.spawn })
    expect(other.ensure(R1, 10).state).toBe("running")
  })

  it("queues beyond its concurrency and starts the earliest deadline first", () => {
    const d = dir(), f = fakeSpawn(d)
    const p = createProver({ dir: d, iterations: 1000, spawn: f.spawn, concurrency: 1 })
    p.ensure(R1, 300)
    expect(p.ensure(R2, 200).state).toBe("queued")
    expect(p.ensure(R3, 100).state).toBe("queued")
    f.children[0].succeed()
    expect(f.children[1].root).toBe(R3)
    f.children[1].succeed()
    expect(f.children[2].root).toBe(R2)
  })

  it("retries a failed run once, then reports failure", () => {
    const d = dir(), f = fakeSpawn(d)
    const p = createProver({ dir: d, iterations: 1000, spawn: f.spawn })
    p.ensure(R1, 10)
    f.children[0].fail("out of memory")
    expect(p.status(R1).state).toBe("running")
    f.children[1].fail("out of memory")
    const s = p.status(R1)
    expect(s).toMatchObject({ state: "failed", attempts: 2 })
    expect(s.reason).toMatch(/out of memory/)
    expect(p.ensure(R1, 10).state).toBe("failed")
    expect(f.children).toHaveLength(2)
  })

  it("refuses an answer for another root or T, and a corrupt stored proof", () => {
    const d = dir(), f = fakeSpawn(d)
    const p = createProver({ dir: d, iterations: 1000, spawn: f.spawn, maxAttempts: 1 })
    p.ensure(R1, 10)
    f.children[0].succeed(proofFor(R2))
    expect(p.status(R1).state).toBe("failed")
    writeFileSync(join(d, `proof-${R3}-1000.json`), "{not json")
    const q = createProver({ dir: d, iterations: 1000, spawn: f.spawn })
    expect(q.status(R3).state).toBe("none")
    expect(readdirSync(d)).not.toContain(`proof-${R3}-1000.json`)
  })

  it("removes partial output, and abort kills children", () => {
    const d = dir(), f = fakeSpawn(d)
    writeFileSync(join(d, `proof-${R1}-1000.json.partial`), "{")
    const p = createProver({ dir: d, iterations: 1000, spawn: f.spawn })
    expect(readdirSync(d)).toEqual([])
    p.ensure(R1, 10)
    p.abort()
    expect(f.children[0].killed).toBe(true)
    expect(readdirSync(d)).toEqual([])
  })

  it("runs the child detached, writing to files, and stop leaves it running", () => {
    const d = dir(), f = fakeSpawn(d)
    const p = createProver({ dir: d, iterations: 1000, spawn: f.spawn })
    p.ensure(R1, 10)
    const c = f.children[0]
    expect(c.opts.detached).toBe(true)
    expect(typeof c.opts.stdio[1]).toBe("number")
    const lock = JSON.parse(readFileSync(join(d, `proof-${R1}-1000.json.lock`), "utf8"))
    expect(lock).toMatchObject({ pid: c.pid, deadlineMs: 10 })
    p.stop()
    expect(c.killed).toBe(false)
  })

  it("a restarted worker adopts a live prover and picks up its answer when it ends", () => {
    const d = dir(), f = fakeSpawn(d)
    createProver({ dir: d, iterations: 1000, spawn: f.spawn }).ensure(R1, 10)
    const pid = f.children[0].pid
    // The worker restarts while the child keeps running.
    let living = true
    const g = fakeSpawn(d), logs: string[] = []
    const q = createProver({ dir: d, iterations: 1000, spawn: g.spawn, alive: (p: number) => living && p === pid, log: (e: string) => logs.push(e) })
    expect(logs).toContain("proof_adopted")
    expect(q.ensure(R1, 10).state).toBe("running")
    expect(g.children).toHaveLength(0)
    // The child finishes: its answer is in the file.
    writeFileSync(join(d, `proof-${R1}-1000.json.out`), JSON.stringify(proofFor(R1)))
    living = false
    expect(q.status(R1).state).toBe("ready")
    expect(readdirSync(d)).toEqual([`proof-${R1}-1000.json`])
  })

  it("a prover that ended while no worker watched is read at start-up; one without an answer is retried", () => {
    const d = dir(), f = fakeSpawn(d)
    const p = createProver({ dir: d, iterations: 1000, spawn: f.spawn, concurrency: 2 })
    p.ensure(R1, 10)
    p.ensure(R2, 20)
    writeFileSync(join(d, `proof-${R1}-1000.json.out`), JSON.stringify(proofFor(R1)))
    // R2's child died with no answer (say, killed by an OOM).
    const g = fakeSpawn(d)
    const q = createProver({ dir: d, iterations: 1000, spawn: g.spawn, alive: () => false })
    expect(q.status(R1).state).toBe("ready")
    expect(q.status(R2).state).toBe("running")
    expect(g.children.map((c: any) => c.root)).toEqual([R2])
  })

  it("checks the proof shape", () => {
    expect(() => checkProof(proofFor(R1), R1, 1000)).not.toThrow()
    expect(() => checkProof({ ...proofFor(R1), y_ser: "ab" }, R1, 1000)).toThrow()
    expect(() => checkProof(proofFor(R1), R1, 1001)).toThrow()
  })

  it.runIf(chia)("proves for real with chiavdf (short T) without blocking the caller", async () => {
    const p = createProver({ dir: dir(), iterations: 1000 })
    expect(p.ensure(FAST, 10).state).toBe("running")
    for (let i = 0; i < 600 && p.status(FAST).state !== "ready"; i++) await wait(100)
    const s = p.status(FAST)
    expect(s.state).toBe("ready")
    expect(s.proof.root).toBe(FAST)
  }, 90_000)
})
