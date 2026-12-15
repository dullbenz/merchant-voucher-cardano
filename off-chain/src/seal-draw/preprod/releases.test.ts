// Launch-time composition over independently pinned releases (offline; no
// provider, no keys). Each release is a fake runtime with its own manifest.
import { describe, expect, it } from "vitest"
import {
  allDrawIds, combinedWalletHistory, composeReleases, parseReleaseConfig, releaseSubmitter,
  releaseWorkers, resultsRouter, safeReason, workerTick,
} from "./releases.mjs"
import { permittedFor, serviceMode } from "./releases-service.mjs"

const PIN1 = "11".repeat(32), PIN2 = "22".repeat(32)

function fakeReader(id: string, digest: string, policy: string, factory: string, over: Record<string, unknown> = {}) {
  return {
    manifest: { id, manifestDigest: digest, drawPolicy: policy, factoryHash: factory },
    identity: async () => ({ via: id }),
    deployment: async () => ({ id, manifestDigest: digest }),
    resolveRefs: async () => new Map([["via", id]]),
    listDraws: async () => ({ items: [], nextCursor: null }),
    getDraw: async () => null,
    positions: async () => ({ orders: [], receipts: [], creatorDraws: [], past: [], nextCursor: null }),
    txStatus: async () => ({ kind: "not_seen", via: id }),
    ...over,
  }
}
function fakeRuntime(id: string, digest: string, policy: string, factory: string) {
  return {
    manifest: { id, manifestDigest: digest, drawPolicy: policy, factoryHash: factory },
    dep: { id, manifestDigest: digest },
    chain: fakeReader(id, digest, policy, factory),
    builder: { build: async (req: { deploymentId: string }) => ({ by: id, req }), assemble: async () => ({ ok: true, by: id }) },
    provider: {},
  }
}
const pilot = () => fakeRuntime("dep-1", PIN1, "a1".repeat(28), "f1".repeat(28))
const v2 = () => fakeRuntime("dep-2", PIN2, "a2".repeat(28), "f2".repeat(28))
const env = (o: Record<string, string>) => ({ ...o })

describe("launch-time release configuration", () => {
  it("a missing or malformed V2 pin disables V2 and keeps the pilot", () => {
    const legacy = `pilot.json|${PIN1}|drain`
    for (const current of [{}, { SD_CURRENT_MANIFEST: "v2.json" }, { SD_CURRENT_MANIFEST: "v2.json", SD_CURRENT_PIN: "XYZ" },
      { SD_CURRENT_MANIFEST: "", SD_CURRENT_PIN: PIN2 }, { SD_CURRENT_PIN: PIN2 }]) {
      const c = parseReleaseConfig(env({ ...current, SD_LEGACY_RELEASES: legacy }))
      expect(c.current).toBeNull()
      expect(c.disabled).toEqual([expect.objectContaining({ role: "current" })])
      expect(c.legacy).toEqual([{ manifestPath: "pilot.json", digest: PIN1, phase: "drain" }])
    }
  })
  it("reads both releases with explicit phases", () => {
    const c = parseReleaseConfig(env({ SD_CURRENT_MANIFEST: "v2.json", SD_CURRENT_PIN: PIN2, SD_LEGACY_RELEASES: ` pilot.json|${PIN1}|recovery ;` }))
    expect(c.current).toEqual({ manifestPath: "v2.json", digest: PIN2 })
    expect(c.legacy).toEqual([{ manifestPath: "pilot.json", digest: PIN1, phase: "recovery" }])
    expect(c.disabled).toEqual([])
  })
  it("an older release's phase is never guessed; repeated pins and an empty set stop the launch", () => {
    for (const bad of [`pilot.json|${PIN1}`, `pilot.json|${PIN1}|`, `pilot.json|${PIN1}|Drain`, `pilot.json|${PIN1}|timed`])
      expect(() => parseReleaseConfig(env({ SD_LEGACY_RELEASES: bad }))).toThrow()
    expect(() => parseReleaseConfig(env({ SD_CURRENT_MANIFEST: "v2.json", SD_CURRENT_PIN: PIN1, SD_LEGACY_RELEASES: `p.json|${PIN1}|drain` }))).toThrow(/twice/)
    expect(() => parseReleaseConfig(env({}))).toThrow(/no release/)
    // A malformed older pin disables that release; with nothing left the launch stops.
    expect(() => parseReleaseConfig(env({ SD_LEGACY_RELEASES: "p.json|abc|drain" }))).toThrow(/no release/)
  })
})

describe("composing releases", () => {
  it("V2 failing verification is not composed; the pilot serves reads, builds and assembly alone", async () => {
    const c = await composeReleases({
      config: parseReleaseConfig(env({ SD_CURRENT_MANIFEST: "v2.json", SD_CURRENT_PIN: PIN2, SD_LEGACY_RELEASES: `p.json|${PIN1}|drain` })),
      connect: async (r: { digest: string }) => {
        if (r.digest === PIN2) throw Error("provider https://x.example/key=abc refused")
        return pilot()
      },
    })
    expect(c.current).toBeNull()
    expect([...c.runtimes.keys()]).toEqual(["dep-1"])
    expect(c.appConfig).toEqual({ legacyManifestDigests: [PIN1] })
    expect(c.status).toEqual([
      { role: "current", digest: PIN2, served: false, reason: "verification failed" },
      { role: "legacy", id: "dep-1", digest: PIN1, served: true },
    ])
    expect(await c.chain.deployment()).toBeNull()
    expect(await c.chain.legacyDeployments()).toEqual([{ id: "dep-1", manifestDigest: PIN1 }])
    expect(await c.chain.identity()).toEqual({ via: "dep-1" })
    expect(await c.chain.txStatus("00".repeat(32), {})).toMatchObject({ via: "dep-1" })
    expect(c.legacyPhase("dep-1")).toBe("drain")
    expect(c.legacyPhase("dep-2")).toBe("recovery")
    expect(await c.builder.build({ deploymentId: "dep-1" })).toMatchObject({ by: "dep-1" })
    expect(() => c.builder.build({ deploymentId: "dep-2" })).toThrow(/no builder/)
    expect(await c.builder.assemble({})).toMatchObject({ by: "dep-1" })
  })
  it("a runtime reporting another digest than its pin is refused", async () => {
    const c = await composeReleases({
      config: parseReleaseConfig(env({ SD_CURRENT_MANIFEST: "v2.json", SD_CURRENT_PIN: PIN2, SD_LEGACY_RELEASES: `p.json|${PIN1}|drain` })),
      connect: async (r: { digest: string }) => (r.digest === PIN2 ? { ...v2(), dep: { manifestDigest: PIN1 } } : pilot()),
    })
    expect(c.current).toBeNull()
    expect(c.status[0]).toMatchObject({ role: "current", served: false, reason: "release digest" })
  })
  it("both releases compose with V2 current; nothing composes when none verifies", async () => {
    const config = parseReleaseConfig(env({ SD_CURRENT_MANIFEST: "v2.json", SD_CURRENT_PIN: PIN2, SD_LEGACY_RELEASES: `p.json|${PIN1}|recovery` }))
    const c = await composeReleases({ config, connect: async (r: { digest: string }) => (r.digest === PIN2 ? v2() : pilot()) })
    expect(c.appConfig).toEqual({ manifestDigest: PIN2, legacyManifestDigests: [PIN1] })
    expect(await c.chain.deployment()).toMatchObject({ id: "dep-2" })
    expect(c.legacyPhase("dep-1")).toBe("recovery")
    await expect(composeReleases({ config, connect: async () => { throw Error("down") } })).rejects.toThrow(/no release/)
  })
  it("never logs a URL, key or path", () => {
    expect(safeReason(Error("GET https://k.example/api failed"))).toBe("verification failed")
    expect(safeReason(Error("open /home/x/provider.env"))).toBe("verification failed")
    expect(safeReason(Error("applied family"))).toBe("applied family")
  })
})

describe("service guards", () => {
  it("approval covers each served pin; an approved release that failed does not block the pilot", () => {
    expect(serviceMode({}, "disabled", [PIN1])).toBe("disabled")
    expect(serviceMode({ SD_APPROVE_PREPROD: `${PIN2},${PIN1}` }, "open", [PIN1])).toBe("open")
    expect(() => serviceMode({ SD_APPROVE_PREPROD: PIN1 }, "open", [PIN1, PIN2])).toThrow(/approval/)
    expect(() => serviceMode({}, "exits", [PIN1])).toThrow(/approval/)
    expect(() => serviceMode({ SD_APPROVE_PREPROD: PIN1 }, "maybe", [PIN1])).toThrow(/mode/)
    expect(() => serviceMode({ SD_APPROVE_PREPROD: PIN1, SD_WORKER_MNEMONIC_FILE: "x" }, "open", [PIN1])).toThrow(/scope/)
  })
  it("delivery follows the write mode and each older release's phase", () => {
    const composed = (phase: string, current: unknown) => ({
      current, runtimes: new Map([["dep-1", {}], ["dep-2", {}]]), legacyPhase: (id: string) => (id === "dep-1" ? phase : "recovery"),
    })
    const withV2 = composed("recovery", { manifest: { id: "dep-2" } })
    const open = permittedFor("open", withV2)
    expect(open({ deploymentId: "dep-1", action: "order" })).toBe(false)
    for (const action of ["fill", "cancel", "contribute", "claim", "refund", "close", "reclaim", "burnLosing"])
      expect(open({ deploymentId: "dep-1", action })).toBe(true)
    expect(open({ deploymentId: "dep-1", action: "create" })).toBe(false)
    expect(open({ deploymentId: "dep-2", action: "create" })).toBe(true)
    expect(open({ deploymentId: "dep-3", action: "cancel" })).toBe(false)
    expect(permittedFor("open", composed("drain", { manifest: { id: "dep-2" } }))({ deploymentId: "dep-1", action: "order" })).toBe(true)
    expect(permittedFor("exits", withV2)({ deploymentId: "dep-2", action: "order" })).toBe(false)
    expect(permittedFor("exits", withV2)({ deploymentId: "dep-2", action: "refund" })).toBe(true)
    expect(permittedFor("disabled", withV2)({ deploymentId: "dep-1", action: "cancel" })).toBe(false)
    // With V2 absent, the pilot is older and still never creates.
    const alone = composed("drain", null)
    expect(permittedFor("open", alone)({ deploymentId: "dep-1", action: "create" })).toBe(false)
    expect(permittedFor("open", alone)({ deploymentId: "dep-1", action: "refund" })).toBe(true)
  })
  it("final checks run against the runtime of the release the intent was quoted for", async () => {
    const runtimes = new Map([["dep-1", pilot()], ["dep-2", v2()]])
    const records: Record<string, unknown> = {
      ["a".repeat(64)]: { deploymentId: "dep-1", bodyHash: "a".repeat(64), manifestDigest: PIN1, action: "refund" },
      ["b".repeat(64)]: { deploymentId: "dep-3", bodyHash: "b".repeat(64), action: "refund" },
      ["c".repeat(64)]: { deploymentId: "dep-1", bodyHash: "c".repeat(64), manifestDigest: PIN2, action: "refund" },
    }
    const store = { read: async (f: (v: { intentByTx: (h: string) => unknown }) => unknown) => f({ intentByTx: (h: string) => records[h] }) }
    const verified: string[] = [], sent: string[] = []
    const make = (signers: string[]) => releaseSubmitter({
      store, runtimes, roles: new Set(["op"]), permitted: () => true,
      verifyFinal: async (rt: { manifest: { id: string } }) => { verified.push(rt.manifest.id) },
      signedKeyHashes: async () => signers,
      send: async (_c: string, h: string) => { sent.push(h); return { kind: "accepted" } },
    })
    const s = make(["user"])
    expect(await s.submit("00", "a".repeat(64))).toEqual({ kind: "accepted" })
    expect(verified).toEqual(["dep-1"])
    for (const h of ["b".repeat(64), "c".repeat(64), "d".repeat(64)])
      expect((await s.submit("00", h)).kind).toBe("rejected")
    expect((await make(["user", "op"]).submit("00", "a".repeat(64))).kind).toBe("rejected")
    expect((await make([]).submit("00", "a".repeat(64))).kind).toBe("rejected")
    expect(sent).toEqual(["a".repeat(64)])
  })
})

describe("history, results and workers across releases", () => {
  const row = (t: string) => ({ kind: "order", drawId: "d", txHash: t, confirmedAt: t })
  it("one unavailable release or an overfull page is reported as partial, not complete", async () => {
    const ready = (rows: unknown[]) => async () => ({ state: "ready", rows })
    expect(await combinedWalletHistory([ready([row("2")]), ready([row("3")])])([])).toEqual({ state: "ready", rows: [row("3"), row("2")] })
    expect((await combinedWalletHistory([ready([row("2")]), async () => { throw Error("x") }])([])).state).toBe("partial")
    expect((await combinedWalletHistory([async () => { throw Error("x") }])([])).state).toBe("unavailable")
    const many = Array.from({ length: 60 }, (_, i) => row(String(1000 + i)))
    const over = await combinedWalletHistory([ready(many), ready(many.map(r => ({ ...r, txHash: r.txHash + "b" })))])([])
    expect(over.state).toBe("partial")
    expect(over.rows).toHaveLength(100)
  })
  it("results route by deploymentId and refuse unknown or repeated IDs", async () => {
    const calls: unknown[] = []
    const route = resultsRouter(new Map([["dep-1", { listResults: async (q: unknown) => { calls.push(q); return { items: [], nextCursor: null } } }]]))
    const res = () => {
      const r = { status: 0, body: "", writeHead(s: number) { r.status = s }, end(b: string) { r.body = b } }
      return r
    }
    const ok = res()
    await route("/api/v1/results?deploymentId=dep-1", ok)
    expect(ok.status).toBe(200)
    expect(JSON.parse(ok.body)).toMatchObject({ deploymentId: "dep-1", items: [] })
    for (const url of ["/api/v1/results?deploymentId=dep-2", "/api/v1/results", "/api/v1/results?deploymentId=dep-1&deploymentId=dep-1"]) {
      const r = res()
      await route(url, r)
      expect(r.status).toBe(404)
    }
    expect(calls).toHaveLength(1)
  })
  it("each release's worker runs on its own; one failing release or draw does not stop the others", async () => {
    const pages: Record<string, { items: { id: string; deploymentId: string }[]; nextCursor: string | null }> = {
      "": { items: [{ id: "d1", deploymentId: "dep-1" }], nextCursor: "c1" },
      c1: { items: [{ id: "d2", deploymentId: "dep-1" }, { id: "boom", deploymentId: "dep-1" }], nextCursor: null },
    }
    const r1 = fakeReader("dep-1", PIN1, "a1".repeat(28), "f1".repeat(28), { listDraws: async (q: { cursor?: string }) => pages[q.cursor ?? ""] })
    const r2 = fakeReader("dep-2", PIN2, "a2".repeat(28), "f2".repeat(28), { listDraws: async () => { throw Error("V2 down") } })
    const steps: string[] = []
    const workers = releaseWorkers({
      runtimes: new Map([["dep-2", { chain: r2 }], ["dep-1", { chain: r1 }]]),
      makeWorker: () => ({
        runStep: async (id: string) => {
          steps.push(id)
          if (id === "boom") throw Error("build failed")
          return { job: "fill" }
        },
      }),
    })
    const out = await workerTick(workers, 0)
    expect(steps).toEqual(["d1", "d2", "boom"])
    expect(out).toEqual([
      { deploymentId: "dep-2", job: "stopped", reason: "draw list unavailable: V2 down" },
      { deploymentId: "dep-1", drawId: "d1", job: "fill" },
      { deploymentId: "dep-1", drawId: "d2", job: "fill" },
      { deploymentId: "dep-1", drawId: "boom", job: "stopped", reason: "build failed" },
    ])
  })
  it("a draw list that repeats a cursor or names another release is an error, not a short list", async () => {
    const loop = fakeReader("dep-1", PIN1, "a1".repeat(28), "f1".repeat(28), { listDraws: async () => ({ items: [], nextCursor: "same" }) })
    await expect(allDrawIds(loop, "dep-1")).rejects.toThrow(/repeated/)
    const foreign = fakeReader("dep-1", PIN1, "a1".repeat(28), "f1".repeat(28), { listDraws: async () => ({ items: [{ id: "x", deploymentId: "dep-2" }], nextCursor: null }) })
    await expect(allDrawIds(foreign, "dep-1")).rejects.toThrow(/another release/)
  })
})
