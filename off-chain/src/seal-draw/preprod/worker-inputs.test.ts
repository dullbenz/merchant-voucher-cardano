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
