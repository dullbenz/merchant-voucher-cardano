import { describe, expect, it } from "vitest"
import { budgetBreaches, budgetSummary, checkLocalChain, localEndpoints, localOnlyFetch } from "./local-guard.mjs"

const ok = { INDEXER_URL: "http://localhost:18080/api/v1/", YACI_ADMIN_URL: "http://127.0.0.1:20000", OGMIOS_URL: "ws://localhost:11337" }

describe("local-only harness guards", () => {
  it("accepts only loopback endpoints with explicit, distinct ports", () => {
    const e = localEndpoints(ok)
    expect(e.indexer).toBe("http://localhost:18080/api/v1/")
    expect([...e.origins]).toEqual(["http://localhost:18080", "http://127.0.0.1:20000"])
    for (const bad of [
      { INDEXER_URL: "https://localhost:18080/api/v1/" },
      { INDEXER_URL: "http://cardano-preprod.blockfrost.io/api/v1/" },
      { INDEXER_URL: "http://localhost/api/v1/" },
      { INDEXER_URL: "http://localhost:18080/api/v0/" },
      { INDEXER_URL: "http://user:pw@localhost:18080/api/v1/" },
      { INDEXER_URL: "http://localhost.evil.example:18080/api/v1/" },
      { INDEXER_URL: "http://10.0.0.5:18080/api/v1/" },
      { YACI_ADMIN_URL: "http://localhost:20000/admin" },
      { OGMIOS_URL: "wss://localhost:11337" },
      { OGMIOS_URL: "ws://192.168.1.2:1337" },
      { OGMIOS_URL: "ws://localhost:18080" },
      { INDEXER_URL: undefined },
    ])
      expect(() => localEndpoints({ ...ok, ...bad })).toThrow()
  })
  it("refuses requests to any other origin and never follows redirects", async () => {
    const seen: unknown[] = []
    const f = localOnlyFetch(async (i: unknown, init: unknown) => { seen.push([String(i), init]); return "ok" }, localEndpoints(ok).origins)
    expect(await f("http://localhost:18080/api/v1/blocks/latest", {})).toBe("ok")
    expect((seen[0] as [string, { redirect: string }])[1].redirect).toBe("error")
    await expect(f("https://cardano-preprod.blockfrost.io/api/v0/blocks/latest", {})).rejects.toThrow(/non-local/)
    await expect(f("http://localhost:9999/x", {})).rejects.toThrow(/non-local/)
    expect(seen).toHaveLength(1)
  })
  it("runs only on the magic-42 devnet with the pinned protocol limits", () => {
    const genesis = { network: "testnet", networkMagic: 42, startTime: "2026-12-15T00:00:00Z" }
    const start = Date.parse(genesis.startTime)
    const block = { time: start / 1000 + 50, slot: 50 }
    const params = { version: { major: 11 }, maxTransactionSize: { bytes: 16384 } }
    expect(checkLocalChain({ genesis, block, params })).toBe(start)
    for (const magic of [1, 2, 764824073]) expect(() => checkLocalChain({ genesis: { ...genesis, networkMagic: magic }, block, params })).toThrow(/public/)
    expect(() => checkLocalChain({ genesis: { ...genesis, networkMagic: 43 }, block, params })).toThrow(/magic-42/)
    expect(() => checkLocalChain({ genesis, block: { ...block, slot: 51 }, params })).toThrow(/genesis/)
    expect(() => checkLocalChain({ genesis, block, params: { ...params, version: { major: 10 } } })).toThrow(/protocol/)
  })
  it("reports every budget breach and summarizes maxima per action", () => {
    const guard = { mem: 4_720_000, cpu: 2_820_000_000, bytes: 15_400 }
    const row = { action: "fill", mem: 731_705, cpu: 294_400_000, declaredMem: 800_000, declaredCpu: 320_000_000, bytes: 4000, fee: 400_000 }
    expect(budgetBreaches(row, guard)).toEqual([])
    expect(budgetBreaches({ ...row, mem: 900_000 }, guard)).toEqual(["memory above declared"])
    expect(budgetBreaches({ ...row, phase: "exp", bytes: 15_500 }, guard)).toEqual(["checkpoint above the worker guard"])
    expect(budgetBreaches({ ...row, fee: 2_000_001, declaredCpu: 3_000_000_001, cpu: 1 }, guard)).toEqual(["fee above 2 tADA", "declared cpu above the project ceiling"])
    expect(budgetSummary([row, { ...row, mem: 740_000, fee: 410_000 }, { ...row, action: "refund", mem: 850_097 }])).toEqual({
      fill: { count: 2, maxMem: 740_000, maxCpu: 294_400_000, maxBytes: 4000, maxFee: 410_000 },
      refund: { count: 1, maxMem: 850_097, maxCpu: 294_400_000, maxBytes: 4000, maxFee: 400_000 },
    })
  })
})
