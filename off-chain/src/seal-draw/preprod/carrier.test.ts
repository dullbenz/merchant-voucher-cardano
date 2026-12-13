import { expect, it } from "vitest"
import { checkCarrierInputs, participantReader, protectCarrier } from "./runtime.mjs"
import { toBech32 } from "../chain/decode.mjs"
import { addressHex } from "../adapters/common.mjs"

const payment = (k: string, stake: string) => toBech32({ key: k.repeat(28), stake: stake.repeat(28) })
const manifest = {
  drawReferenceAddress: payment("11", "22"),
  drawReferenceRef: { txHash: "aa".repeat(32), outputIndex: 4 },
}
const locked = manifest.drawReferenceRef.txHash + "#4"
const buyer = addressHex(payment("33", "44"))
it("keeps the carrier credential and reference out of every browser quote", async () => {
  let calls = 0
  const builder = protectCarrier(manifest, {
    async build() {
      calls++
      return "quote"
    },
  })
  const wallet = {
    changeHex: buyer,
    receiveHex: buyer,
    utxoRefs: ["bb".repeat(32) + "#0"],
    collateralRefs: [],
  }
  for (const change of [
    { changeHex: addressHex(payment("11", "55")) },
    { receiveHex: addressHex(manifest.drawReferenceAddress) },
    { utxoRefs: [locked] },
    { collateralRefs: [locked] },
  ]) {
    await expect(builder.build({ wallet: { ...wallet, ...change } })).rejects.toMatchObject({
      code: "wrong_account",
    })
  }
  expect(calls).toBe(0)
  expect(await builder.build({ wallet })).toBe("quote")
  expect(calls).toBe(1)
})
it("checks additional wallet payment keys without restricting the read-only balance reader", async () => {
  const other = "bb".repeat(32) + "#0"
  const mixed = new Map([[other, { addressHex: addressHex(payment("11", "99")) }]])
  const chain = { resolveRefs: async () => mixed }
  const reader = participantReader(manifest, chain)
  await expect(reader.resolveRefs([other])).rejects.toMatchObject({ code: "wrong_account" })
  expect(await chain.resolveRefs()).toBe(mixed)
  mixed.set(other, { addressHex: buyer })
  expect(await reader.resolveRefs([other])).toBe(mixed)
})
it("allows references but never spending or collateralizing the carrier in a final body", () => {
  const input = (n: number) => ({
    transactionId: () => manifest.drawReferenceRef.txHash,
    index: () => BigInt(n),
  })
  const body = {
    inputs: () => [input(1)],
    collateral: () => [input(2)],
    referenceInputs: () => [input(4)],
    requiredSigners: () => undefined,
  }
  const live = new Map([
    [locked, { addressHex: addressHex(manifest.drawReferenceAddress) }],
    [manifest.drawReferenceRef.txHash + "#1", { addressHex: buyer }],
    [manifest.drawReferenceRef.txHash + "#2", { addressHex: buyer }],
  ])
  expect(() => checkCarrierInputs(manifest, body, live)).not.toThrow()
  for (const property of ["inputs", "collateral"])
    expect(() => checkCarrierInputs(manifest, { ...body, [property]: () => [input(4)] }, live)).toThrow(
      /reference input/,
    )
  const requiredSigners = () => [{ toCore: () => "11".repeat(28) }]
  expect(() => checkCarrierInputs(manifest, { ...body, requiredSigners }, live)).toThrow(/reference input/)
  live.set(manifest.drawReferenceRef.txHash + "#2", { addressHex: addressHex(payment("11", "77")) })
  expect(() => checkCarrierInputs(manifest, body, live)).toThrow(/separate participant/)
})
