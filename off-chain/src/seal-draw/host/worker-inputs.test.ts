// The worker wallet: every confirmed plain ADA output at its address, of any
// amount, except its collateral, the reference scripts and outputs of a
// transaction still being followed. Offline.
import { expect, it } from "vitest"
import { confirmedWorkerOutputs, selectWorkerInputs, collateralSource, spendable } from "./worker-funds.mjs"
import { WORKER_COLLATERAL } from "./runtime.mjs"

const address = "worker"
const hash = "42".repeat(32)
// Both reference scripts of the release: never spendable by the worker.
const carrierRef = { txHash: "67".repeat(32), outputIndex: 0 }
const verifierRef = { txHash: "67".repeat(32), outputIndex: 1 }
const locked = [carrierRef, verifierRef]
const own = "23".repeat(32), pendingHash = "24".repeat(32)
const records = [{ hash: own, confirmed: { depth: 3 } }, { hash: pendingHash, confirmed: null }]
function ada(outputIndex: number, quantity: string, txHash = hash, extra: any = {}) {
  return { input: { outputIndex, txHash }, output: { address, amount: [{ unit: "lovelace", quantity }], ...extra } }
}
const all = (items: any[]) => new Set(items.map(u => u.input.txHash + "#" + u.input.outputIndex))

it("uses every confirmed output of any amount, the two reused V2 outputs included, with no seed to name", () => {
  const big = [ada(0, "997000000"), ada(1, "1003000000")]
  const w = selectWorkerInputs(big, address, locked, all(big))
  expect(w).toEqual({ funds: big, reserved: null })
  expect(spendable(w)).toBe(2_000_000_000n)
  expect(collateralSource(w)).toBe(big[1])
  // A later top-up of any size is simply more funds.
  const topUp = ada(0, "45000000000000000", "e5".repeat(32))
  expect(selectWorkerInputs([...big, topUp], address, locked, all([...big, topUp])).funds).toEqual([...big, topUp])
})

it("keeps the first exact 5 ADA output as collateral and spends any other", () => {
  const c1 = ada(3, String(WORKER_COLLATERAL)), c2 = ada(2, String(WORKER_COLLATERAL)), f = ada(0, "50000000")
  const w = selectWorkerInputs([c1, f, c2], address, locked, all([c1, f, c2]))
  expect(w.reserved).toBe(c2)
  expect(w.funds).toEqual([c1, f])
  // A near-collateral amount is a fund, never the collateral.
  expect(selectWorkerInputs([ada(0, "5000001")], address, locked, all([ada(0, "5000001")])).reserved).toBeNull()
  expect(collateralSource({ funds: [ada(0, "7999999")] })).toBeNull()
})

it("ignores reference scripts, unconfirmed, foreign, token, datum and script outputs", () => {
  const f = ada(0, "50000000")
  const ref = ada(0, "66718800", carrierRef.txHash), vref = ada(1, "40000000", verifierRef.txHash)
  const odd = [
    ada(1, "1000000", hash, { address: "other" }),
    ada(2, "1000000", hash, { dataHash: "ab" }),
    ada(3, "1000000", hash, { scriptRef: "ab" }),
    ada(4, "1000000", hash, { plutusData: "ab" }),
    ada(5, "1000000", hash, { scriptHash: "ab" }),
    { input: { outputIndex: 6, txHash: hash }, output: { address, amount: [{ unit: "lovelace", quantity: "2000000" }, { unit: "ab".repeat(28), quantity: "1" }] } },
  ]
  const items = [f, ref, vref, ...odd, ada(7, "9000000")]
  const confirmed = all([f, ref, vref, ...odd])
  expect(selectWorkerInputs(items, address, locked, confirmed)).toEqual({ funds: [f], reserved: null })
  expect(() => selectWorkerInputs([f, f], address, locked, confirmed)).toThrow(/repeated/)
})

it("admits outputs of confirmed worker transactions and of any valid transaction DEPTH deep, never a pending one", async () => {
  const fresh = "a1".repeat(32), immature = "b2".repeat(32), invalid = "c3".repeat(32), forged = "d4".repeat(32)
  const seen: string[] = []
  const provider = { get: async (path: string) => {
    const h = path.split("/")[1]
    seen.push(h)
    return { hash: h === forged ? fresh : h, block_height: h === immature ? 99 : 98, valid_contract: h !== invalid }
  } }
  const items = [
    ada(0, "50000000", fresh), ada(1, "10000000", fresh),
    ada(0, "2000000", immature), ada(0, "2000000", invalid), ada(0, "3000000", forged),
    ada(1, "74000000", own), ada(1, "74000000", pendingHash),
    ada(0, "66718800", carrierRef.txHash),
    ada(5, "2000000", fresh, { address: "not-worker" }),
  ]
  const cache = new Map()
  const refs = await confirmedWorkerOutputs(items, address, records, locked, provider, 100, cache)
  expect([...refs].sort()).toEqual([fresh + "#0", fresh + "#1", own + "#1"].sort())
  // One lookup per transaction; the worker's own confirmed transactions need none.
  expect(seen).toEqual([fresh, immature, invalid, forged])
  // Confirmed transactions are cached; unconfirmed ones are asked again.
  seen.length = 0
  await confirmedWorkerOutputs(items, address, records, locked, provider, 100, cache)
  expect(seen).toEqual([immature, invalid, forged])
  await expect(confirmedWorkerOutputs(items, address, records, locked, provider, 2)).rejects.toThrow(/height/)
})
