import { expect, it } from "vitest"
import { confirmedWorkerTopUps, selectWorkerInputs } from "./worker-canary.mjs"

const hash = "42".repeat(32)
const address = "worker"
const funding = { address, seed: hash + "#5", reserved: hash + "#2" }
const carrier = { txHash: "67".repeat(32), outputIndex: 0 }
const transaction = "23".repeat(32)
const records = [{ hash: transaction, confirmed: { depth: 3 } }]
function ada(outputIndex: number, quantity: string, txHash = hash) {
  return { input: { outputIndex, txHash }, output: { address, amount: [{ unit: "lovelace", quantity }] } }
}
const seed = ada(5, "75000000"),
  reserved = ada(2, "5000000"),
  change = ada(1, "74000000", transaction)
it("isolates the worker seed and confirmed returns even when a reference script is omitted by the provider", () => {
  const stray = ada(4, "95000000")
  const reference = ada(0, "66718800", carrier.txHash)
  const items = [reserved, reference, stray]
  expect(selectWorkerInputs([...items, seed], funding, [], carrier)).toEqual({ reserved, funds: [seed] })
  expect(selectWorkerInputs([...items, change], funding, records, carrier)).toEqual({
    reserved,
    funds: [change],
  })
  expect(() =>
    selectWorkerInputs(
      [...items, change],
      funding,
      [{ hash: transaction, confirmed: { depth: 2 } }],
      carrier,
    ),
  ).toThrow()
  expect(() =>
    selectWorkerInputs(
      [...items, reference],
      funding,
      [{ hash: carrier.txHash, confirmed: { depth: 3 } }],
      carrier,
    ),
  ).toThrow()
})
it("tracks an approved larger seed exactly, spends it like any seed, and follows its change", () => {
  const big = ada(5, "1994824819")
  const approved = { ...funding, seedLovelace: "1994824819" }
  expect(selectWorkerInputs([reserved, big], approved, [], carrier)).toEqual({ reserved, funds: [big] })
  // Without the approval (old path) the same output is not a seed.
  expect(() => selectWorkerInputs([reserved, big], funding, [], carrier)).toThrow(/no unique approved/)
  // A different amount at the seed ref is never accepted.
  expect(() => selectWorkerInputs([reserved, ada(5, "1994824818")], approved, [], carrier)).toThrow(/no unique approved/)
  // After the first confirmed job, the worker runs on its own confirmed change.
  const bigChange = ada(1, "1982600000", transaction)
  expect(selectWorkerInputs([reserved, bigChange], approved, records, carrier)).toEqual({ reserved, funds: [bigChange] })
})

it("has no 2000 tADA ceiling: a larger approved seed and a larger confirmed top-up are both usable", async () => {
  const huge = ada(5, "2494824819")
  const approved = { ...funding, seedLovelace: "2494824819" }
  expect(selectWorkerInputs([reserved, huge], approved, [], carrier)).toEqual({ reserved, funds: [huge] })
  // A plain ADA top-up above 2000 tADA counts once its transaction is valid and at depth >= 3.
  const fresh = "e5".repeat(32), shallow = "f6".repeat(32)
  const topUp = ada(0, "2500000000", fresh), early = ada(0, "3000000000", shallow)
  const provider = { get: async (path: string) => {
    const h = path.split("/")[1]
    return { hash: h, block_height: h === shallow ? 99 : 98, valid_contract: true }
  } }
  const items = [reserved, huge, topUp, early]
  const refs = await confirmedWorkerTopUps(items, approved, [], carrier, provider, 100)
  expect([...refs]).toEqual([fresh + "#0"])
  expect(selectWorkerInputs(items, approved, [], carrier, refs)).toEqual({ reserved, funds: [huge, topUp] })
})

it("rejects overlaps, duplicates, foreign addresses, data and script outputs", () => {
  for (const u of [seed, reserved])
    expect(() => selectWorkerInputs([seed, reserved], funding, [], u.input)).toThrow()
  expect(() => selectWorkerInputs([seed, seed, reserved], funding, [], carrier)).toThrow()
  for (const extra of [
    { address: "other" },
    { dataHash: "ab" },
    { scriptRef: "ab" },
    { plutusData: "ab" },
    { scriptHash: "ab" },
  ]) {
    expect(() =>
      selectWorkerInputs([{ ...seed, output: { ...seed.output, ...extra } }, reserved], funding, [], carrier),
    ).toThrow()
  }
})

it("admits only valid, confirmed plain ADA top-ups, not pending worker returns or the carrier", async () => {
  const fresh = "a1".repeat(32), immature = "b2".repeat(32), invalid = "c3".repeat(32)
  const topUp = ada(0, "50000000", fresh)
  const extra = ada(1, "10000000", fresh)
  const forged = ada(2, "3000000", "d4".repeat(32))
  const sibling = { ...ada(3, "500000", fresh), output: { ...ada(3, "500000", fresh).output, dataHash:"aa" } }
  const reference = ada(0, "66718800", carrier.txHash)
  const seen: string[] = []
  const provider = { get: async (path: string) => {
    const hash = path.split("/")[1]
    seen.push(hash)
    return { hash: hash === forged.input.txHash ? fresh : hash,
      block_height: hash === immature ? 99 : 98, valid_contract:hash !== invalid }
  } }
  const pending = [{ hash:transaction, confirmed:null }]
  const items = [reserved, topUp, extra, sibling, reference, change, ada(0,"2000000",immature),
    ada(0,"2000000",invalid), forged,
    { ...ada(5,"2000000",fresh), output:{...ada(5,"2000000",fresh).output,address:"not-worker"} }]
  const refs = await confirmedWorkerTopUps(items,funding,pending,carrier,provider,100)
  expect([...refs]).toEqual([fresh+"#0",fresh+"#1"])
  expect(seen).toEqual([fresh,immature,invalid,forged.input.txHash])
  expect(selectWorkerInputs(items,funding,pending,carrier,refs)).toEqual({ reserved, funds:[topUp,extra] })
})
