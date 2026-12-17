import { describe, expect, it } from "vitest"
import { cachedProvider, ttlOf } from "./cached-provider.mjs"

function fake() {
  const calls: string[] = []
  let fail = false
  const provider = {
    async get(path: string) {
      calls.push(path)
      if (fail) throw Error("down")
      if (path.startsWith("txs/missing")) return null
      return { path, n: calls.length }
    },
    async fetchAddressUTxOs(a: string) {
      calls.push("addr:" + a)
      return [{ a, n: calls.length }]
    },
    async fetchUTxOs(h: string, i?: number) {
      calls.push(`utxo:${h}#${i}`)
      return [{ h, i }]
    },
    async evaluateTx() {
      calls.push("evaluate")
      return []
    },
  }
  return { provider, calls, setFail: (v: boolean) => (fail = v) }
}

describe("service read cache", () => {
  it("keeps fixed data, briefly keeps live views and recent transactions, and passes the rest through", () => {
    expect(ttlOf("genesis")).toBe(Infinity)
    expect(ttlOf("epochs/331/parameters")).toBe(Infinity)
    expect(ttlOf("blocks/latest")).toBe(3_000)
    expect(ttlOf("blocks/5533322")).toBe(20_000)
    expect(ttlOf("txs/" + "a".repeat(64))).toBe(20_000)
    expect(ttlOf("txs/" + "a".repeat(64) + "/utxos")).toBe(5_000)
    expect(ttlOf("addresses/addr_test1xyz/utxos")).toBe(3_000)
    expect(ttlOf("tx/submit")).toBe(0)
  })

  it("serves repeats from the cache until they expire, and shares reads in flight", async () => {
    let t = 1_000
    const f = fake()
    const p = cachedProvider(f.provider, { now: () => t })
    const [a, b] = await Promise.all([p.get("blocks/latest"), p.get("blocks/latest")])
    expect(a).toBe(b)
    expect(f.calls).toEqual(["blocks/latest"])
    await p.get("blocks/latest")
    expect(f.calls.length).toBe(1)
    t += 3_001
    await p.get("blocks/latest")
    expect(f.calls.length).toBe(2)
    await p.get("genesis")
    t += 1e9
    await p.get("genesis")
    expect(f.calls.filter((c) => c === "genesis").length).toBe(1)
  })

  it("never caches errors or empty answers", async () => {
    const f = fake()
    const p = cachedProvider(f.provider)
    f.setFail(true)
    await expect(p.get("genesis")).rejects.toThrow("down")
    f.setFail(false)
    await p.get("genesis")
    await p.get("txs/missing")
    await p.get("txs/missing")
    expect(f.calls).toEqual(["genesis", "genesis", "txs/missing", "txs/missing"])
  })

  it("drops live entries after a submission but keeps fixed ones; other methods pass through", async () => {
    const f = fake()
    const p = cachedProvider(f.provider)
    await p.get("genesis")
    await p.fetchAddressUTxOs("addr1")
    await p.fetchAddressUTxOs("addr1")
    p.invalidate()
    await p.get("genesis")
    await p.fetchAddressUTxOs("addr1")
    await p.evaluateTx()
    await p.evaluateTx()
    expect(f.calls).toEqual(["genesis", "addr:addr1", "addr:addr1", "evaluate", "evaluate"])
  })

  it("is bounded", async () => {
    const f = fake()
    const p = cachedProvider(f.provider, { maxEntries: 2 })
    for (const n of [1, 2, 3]) await p.get(`epochs/${n}/parameters`)
    await p.get("epochs/1/parameters")
    expect(f.calls.filter((c) => c === "epochs/1/parameters").length).toBe(2)
  })
})
