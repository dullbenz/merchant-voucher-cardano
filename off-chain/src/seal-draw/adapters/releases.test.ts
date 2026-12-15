// Release routers: each request reaches only the release it names; releases
// that could be confused are never composed. Test doubles only.
import { describe, expect, it } from "vitest"
import { createReleaseBuilder, createReleaseReader } from "./releases.mjs"

const manifest = (id: string, policy: string, factory: string, digest: string) => ({ id, drawPolicy: policy.repeat(28), factoryHash: factory.repeat(28), manifestDigest: digest.repeat(32) })
function fakeReader(m: ReturnType<typeof manifest>, calls: string[]) {
  return {
    manifest: m,
    identity: async () => (calls.push(`${m.id}:identity`), { tip: m.id }),
    deployment: async () => (calls.push(`${m.id}:deployment`), { id: m.id }),
    resolveRefs: async () => (calls.push(`${m.id}:resolve`), new Map()),
    listDraws: async (q: any) => (calls.push(`${m.id}:list:${q.deploymentId}`), { items: [{ deploymentId: m.id }], nextCursor: null }),
    getDraw: async (dep: string) => (calls.push(`${m.id}:get:${dep}`), { deploymentId: m.id }),
    positions: async (q: any) => (calls.push(`${m.id}:positions:${q.deploymentId}:${q.cursor ?? ""}`), { orders: [m.id], receipts: [], creatorDraws: [], past: [], nextCursor: null }),
    txStatus: async () => (calls.push(`${m.id}:tx`), { kind: "not_seen" }),
  }
}

describe("release routers", () => {
  const v1 = manifest("dep-1", "ab", "fa", "11")
  const v2 = manifest("dep-2", "cd", "fd", "22")

  it("routes draw reads by deployment ID and chain-wide reads to the current release", async () => {
    const calls: string[] = []
    const r = createReleaseReader({ current: fakeReader(v2, calls), legacy: [fakeReader(v1, calls)] })
    expect(await r.deployment()).toEqual({ id: "dep-2" })
    expect(await r.legacyDeployments()).toEqual([{ id: "dep-1" }])
    expect(await r.getDraw("dep-1", "d")).toEqual({ deploymentId: "dep-1" })
    expect(await r.getDraw("dep-9", "d")).toBeNull()
    expect((await r.listDraws({ deploymentId: "dep-2", limit: 5 })).items).toEqual([{ deploymentId: "dep-2" }])
    expect((await r.listDraws({ deploymentId: "dep-9", limit: 5 })).items).toEqual([])
    expect((await r.positions({ deploymentId: "dep-1", addressesHex: [], cursor: "3" })).orders).toEqual(["dep-1"])
    expect((await r.positions({ deploymentId: "dep-9", addressesHex: [] })).orders).toEqual([])
    await r.resolveRefs([])
    await r.txStatus("h", {})
    expect(calls).toEqual([
      "dep-2:deployment", "dep-1:deployment", "dep-1:get:dep-1", "dep-2:list:dep-2", "dep-1:positions:dep-1:3", "dep-2:resolve", "dep-2:tx",
    ])
    expect(r.release("dep-1")?.manifest).toBe(v1)
  })

  it("refuses to compose releases that share an ID, a draw policy, a factory or a digest", () => {
    const calls: string[] = []
    for (const clash of [manifest("dep-2", "ee", "ef", "33"), manifest("dep-3", "cd", "ef", "33"), manifest("dep-3", "ee", "fd", "33"), manifest("dep-3", "ee", "ef", "22")]) {
      expect(() => createReleaseReader({ current: fakeReader(v2, calls), legacy: [fakeReader(clash, calls)] })).toThrow(/share/)
    }
  })

  it("builds only with the named release's builder and never falls back", async () => {
    const built: string[] = []
    const b = createReleaseBuilder([
      { manifest: v2, builder: { build: async (q: any) => (built.push("v2:" + q.deploymentId), {}), assemble: async () => ({ ok: false, reason: "v2" }) } },
      { manifest: v1, builder: { build: async (q: any) => (built.push("v1:" + q.deploymentId), {}), assemble: async () => ({ ok: false, reason: "v1" }) } },
    ])
    await b.build({ deploymentId: "dep-1" })
    await b.build({ deploymentId: "dep-2" })
    expect(built).toEqual(["v1:dep-1", "v2:dep-2"])
    expect(() => b.build({ deploymentId: "dep-9" })).toThrow(/no builder/)
    expect(() => createReleaseBuilder([{ manifest: v1, builder: {} }, { manifest: v1, builder: {} }])).toThrow(/two builders/)
  })
})
