// Release-aware operator workers (spec/seal-draw-v2.md, "Operator workers").
// Offline: no provider, key or network.
import { describe, expect, it } from "vitest"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { serializeAddressObj, pubKeyAddress } from "@meshsdk/core"
import { approved, fundedFor, lockPaths, peerKeys, pin as PILOT, workerPin, WORKER_MIN_FUNDS } from "./judge-worker.mjs"
import { heartbeat } from "./judge.mjs"
import { FRESH_MS, STALL_MS, heartbeatRecord, parseHeartbeats, readHeartbeat, workerHealth } from "./worker-health.mjs"
import { operatorKeys, permittedFor, workerAddresses, workerReadiness } from "./releases-service.mjs"

const V2 = "ab".repeat(32)
const addr = (k: string) => serializeAddressObj(pubKeyAddress(k.repeat(28)), 0)
const W1 = addr("31"), W2 = addr("32")
const NOW = 1_800_000_000_000

describe("worker pin and approval", () => {
  it("defaults to the pilot exactly as before, and serves V2 only when the app signs for it", () => {
    expect(workerPin({ VITE_SEALDRAW_MANIFEST_SHA256: PILOT })).toBe(PILOT)
    // After the cutover the pilot is a legacy pin and its worker keeps running.
    expect(workerPin({ VITE_SEALDRAW_MANIFEST_SHA256: V2, VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S: PILOT })).toBe(PILOT)
    expect(workerPin({ SD_WORKER_PIN: V2, VITE_SEALDRAW_MANIFEST_SHA256: V2, VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S: PILOT })).toBe(V2)
    expect(() => workerPin({ VITE_SEALDRAW_MANIFEST_SHA256: V2 })).toThrow(/scope/)
    expect(() => workerPin({ SD_WORKER_PIN: V2, VITE_SEALDRAW_MANIFEST_SHA256: PILOT })).toThrow(/scope/)
    expect(() => workerPin({ SD_WORKER_PIN: "x", VITE_SEALDRAW_MANIFEST_SHA256: "x" })).toThrow(/pin/)
    expect(() => workerPin({ VITE_SEALDRAW_MANIFEST_SHA256: V2, VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S: PILOT + ",bad" })).toThrow(/legacy/)
  })
  it("run mode needs that release's own schedule (and contribution) approval", () => {
    const env = { SD_WORKER_PIN: V2, VITE_SEALDRAW_MANIFEST_SHA256: V2, SD_WORKER_MNEMONIC_FILE: "/k" }
    expect(() => approved(env, "run")).toThrow(/approval/)
    expect(() => approved({ ...env, SD_APPROVE_SCHEDULE: PILOT + ":confirmed-inputs-v1" }, "run")).toThrow(/approval/)
    expect(approved({ ...env, SD_APPROVE_SCHEDULE: V2 + ":confirmed-inputs-v1" }, "run")).toEqual({ active: true, seal: false, pin: V2 })
    expect(() => approved({ ...env, SD_APPROVE_SCHEDULE: V2 + ":confirmed-inputs-v1", SD_APPROVE_SEAL: PILOT + ":1500000" }, "run")).toThrow(/contribution/)
    expect(approved({ VITE_SEALDRAW_MANIFEST_SHA256: PILOT })).toEqual({ active: false, seal: false, pin: PILOT })
    expect(() => approved({ VITE_SEALDRAW_MANIFEST_SHA256: PILOT, SD_WORKER_MNEMONIC_FILE: "/k" })).toThrow(/observe/)
    expect(() => approved({ VITE_SEALDRAW_MANIFEST_SHA256: PILOT, SEALDRAW_ROUTE_FILE: "/r" })).toThrow(/scope/)
  })
})

describe("partitioned inputs: one key, one process", () => {
  it("the pilot keeps worker.lock; another release has its own; a shared key lock blocks a second process", () => {
    expect(lockPaths({}, PILOT, W1, "/s")).toEqual(["/s/worker.lock"])
    expect(lockPaths({}, V2, W2, "/s")).toEqual([`/s/worker-${V2}.lock`])
    const both = lockPaths({ SD_WORKER_LOCKS: "/run/sd" }, V2, W2, "/s")
    expect(both[1]).toBe("/run/sd/key-" + "32".repeat(28) + ".lock")
    // Two release workers misconfigured with one key collide on the same key lock.
    expect(lockPaths({ SD_WORKER_LOCKS: "/run/sd" }, PILOT, W2, "/p")[1]).toBe(both[1])
    expect(() => lockPaths({ SD_WORKER_LOCKS: "run/sd" }, V2, W2, "/s")).toThrow(/locks directory/)
  })
  it("a non-pilot worker must name its peers and never share a key with one", () => {
    expect(peerKeys({}, PILOT, W1)).toEqual([])
    expect(() => peerKeys({}, V2, W2)).toThrow(/peer workers required/)
    expect(peerKeys({ SD_PEER_WORKER_ADDRESSES: W1 }, V2, W2)).toEqual(["31".repeat(28)])
    expect(() => peerKeys({ SD_PEER_WORKER_ADDRESSES: `${W1},${W2}` }, V2, W2)).toThrow(/shared/)
    expect(() => peerKeys({ SD_PEER_WORKER_ADDRESSES: `${W1},${W1}` }, V2, W2)).toThrow(/repeated/)
    expect(() => peerKeys({ SD_PEER_WORKER_ADDRESSES: "addr_test1wscript" }, V2, W2)).toThrow()
  })
  it("the service refuses every worker key as a participant and refuses two workers on one key", () => {
    expect(workerAddresses({ SD_WORKER_ADDRESS: W1 })).toEqual([W1])
    expect(workerAddresses({ SD_WORKER_ADDRESSES: `${W1}, ${W2}`, SD_WORKER_ADDRESS: W1 })).toEqual([W1, W2])
    expect(() => workerAddresses({})).toThrow(/worker address/)
    const keys = operatorKeys(new Map(), [W1, W2])
    expect([...keys]).toEqual(["31".repeat(28), "32".repeat(28)])
    expect(() => operatorKeys(new Map(), [W1, W1])).toThrow(/overlap/)
    expect([...operatorKeys(new Map(), W1)]).toEqual(["31".repeat(28)])
  })
  it("funded means approved inputs worth a verification deposit plus fees, and reserved collateral", () => {
    const u = (q: bigint) => ({ output: { amount: [{ unit: "lovelace", quantity: String(q) }] } })
    expect(fundedFor({ funds: [u(WORKER_MIN_FUNDS)], reserved: {} })).toBe(true)
    expect(fundedFor({ funds: [u(10_000_000n), u(4_000_000n)], reserved: {} })).toBe(true)
    expect(fundedFor({ funds: [u(WORKER_MIN_FUNDS - 1n)], reserved: {} })).toBe(false)
    expect(fundedFor({ funds: [u(WORKER_MIN_FUNDS)] })).toBe(false)
    expect(fundedFor(undefined)).toBe(false)
  })
})

describe("heartbeat health: online only when the worker can act", () => {
  const beat = (o: Record<string, unknown> = {}) => ({ ...heartbeatRecord({ pin: V2, release: 2, ms: NOW - 1000, running: true, funded: true }), ...o })
  it("fresh, running, funded and not stalled is online; anything else is not", () => {
    expect(workerHealth(beat(), { pin: V2, now: NOW, strict: true })).toBe("online")
    expect(workerHealth(beat({ funded: false }), { pin: V2, now: NOW, strict: true })).toBe("paused")
    expect(workerHealth(beat({ running: false }), { pin: V2, now: NOW, strict: true })).toBe("paused")
    expect(workerHealth(beat({ ms: NOW - FRESH_MS }), { pin: V2, now: NOW, strict: true })).toBe("unknown")
    expect(workerHealth(beat({ ms: NOW + 1 }), { pin: V2, now: NOW, strict: true })).toBe("unknown")
    expect(workerHealth(beat(), { pin: PILOT, now: NOW, strict: true })).toBe("unknown")
    expect(workerHealth(null, { pin: V2, now: NOW })).toBe("unknown")
    // Following one hash briefly is normal; for longer than STALL_MS it cannot act.
    expect(workerHealth(beat({ following: "cd".repeat(32), followingSince: NOW - 60_000 }), { pin: V2, now: NOW, strict: true })).toBe("online")
    expect(workerHealth(beat({ following: "cd".repeat(32), followingSince: NOW - STALL_MS - 1 }), { pin: V2, now: NOW, strict: true })).toBe("paused")
    expect(workerHealth(beat({ following: "zz", followingSince: NOW }), { pin: V2, now: NOW, strict: true })).toBe("unknown")
  })
  it("the pilot's earlier heartbeat format stays readable for display, but never opens a Create gate", () => {
    const old = { pin: PILOT, ms: NOW - 1000, running: true }
    expect(workerHealth(old, { pin: PILOT, now: NOW })).toBe("online")
    expect(workerHealth(old, { pin: PILOT, now: NOW, strict: true })).toBe("unknown")
  })
  it("heartbeat files: owner-written only, small, parsed per release", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-"))
    try {
      const p = join(dir, "pilot")
      expect(heartbeat(p)).toBe(false)
      writeFileSync(p, JSON.stringify({ pin: PILOT, ms: Date.now() - 1000, running: true }), { mode: 0o644 })
      expect(heartbeat(p)).toBe(true)
      writeFileSync(p, JSON.stringify(heartbeatRecord({ pin: PILOT, release: 1, ms: Date.now() - 1000, running: true, funded: false })))
      expect(heartbeat(p)).toBe(false)
      chmodSync(p, 0o666)
      expect(readHeartbeat(p)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true })
    }
    expect([...parseHeartbeats(`${PILOT}|/run/a;${V2}|/run/b`)]).toEqual([[PILOT, "/run/a"], [V2, "/run/b"]])
    expect(parseHeartbeats("").size).toBe(0)
    for (const bad of [`${PILOT}|rel`, `x|/a`, `${PILOT}|/a;${PILOT}|/b`, `${PILOT}|/a|x`]) expect(() => parseHeartbeats(bad)).toThrow()
  })
})

describe("service readiness gate", () => {
  const rt = (id: string, digest: string) => ({ manifest: { id, manifestDigest: digest } })
  const composed = (current = true) => ({
    current: current ? rt("dep-2", V2) : null,
    runtimes: new Map([["dep-2", rt("dep-2", V2)], ["dep-1", rt("dep-1", PILOT)]]),
    legacyPhase: () => "drain",
  })
  const files = new Map([[V2, "/v2"], [PILOT, "/p"]])
  const beats: Record<string, unknown> = {}
  const read = (p: string) => beats[p] ?? null
  it("Create opens only for the current release with its own strictly online worker", () => {
    const r = workerReadiness(composed(), files, { read, now: () => NOW })
    expect(r.createGate("dep-2")).toBe(false)
    expect(r.status("dep-2")).toBe("unknown")
    beats["/v2"] = heartbeatRecord({ pin: V2, release: 2, ms: NOW - 1000, running: true, funded: false })
    expect(r.createGate("dep-2")).toBe(false)
    expect(r.status("dep-2")).toBe("paused")
    beats["/v2"] = heartbeatRecord({ pin: V2, release: 2, ms: NOW - 1000, running: true, funded: true })
    expect(r.createGate("dep-2")).toBe(true)
    expect(r.status("dep-2")).toBe("online")
    // The pilot's worker never opens anything: the pilot takes no new draws.
    beats["/p"] = heartbeatRecord({ pin: PILOT, release: 1, ms: NOW - 1000, running: true, funded: true })
    expect(r.createGate("dep-1")).toBe(false)
    expect(r.status("dep-1")).toBe("online")
    // A heartbeat file of the wrong release is never accepted.
    expect(workerReadiness(composed(), new Map([[V2, "/p"]]), { read, now: () => NOW }).createGate("dep-2")).toBe(false)
    expect(workerReadiness(composed(false), files, { read, now: () => NOW }).createGate("dep-2")).toBe(false)
    expect(workerReadiness(composed(), new Map(), { read, now: () => NOW }).createGate("dep-2")).toBe(false)
  })
  it("delivery re-checks the gate for create only; every other action and the pilot are unaffected", () => {
    let open = false
    const permit = permittedFor("open", composed(), () => open)
    expect(permit({ action: "create", deploymentId: "dep-2" })).toBe(false)
    for (const action of ["order", "fill", "cancel", "contribute", "claim", "refund", "close", "reclaim", "burnLosing"]) {
      expect(permit({ action, deploymentId: "dep-2" })).toBe(true)
      expect(permit({ action, deploymentId: "dep-1" })).toBe(true)
    }
    open = true
    expect(permit({ action: "create", deploymentId: "dep-2" })).toBe(true)
    expect(permit({ action: "create", deploymentId: "dep-1" })).toBe(false)
    // The default (no gate argument) keeps earlier behaviour.
    expect(permittedFor("open", composed())({ action: "create", deploymentId: "dep-2" })).toBe(true)
  })
})
