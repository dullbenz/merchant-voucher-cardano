import { expect, it } from "vitest"
// The reference scripts (draw and verifier) are never spendable or usable as
// collateral, and their key may never act as a participant.
import { checkReferenceInputs as checkCarrierInputs, participantReader as reader, protectReferences } from "./runtime.mjs"
import { toBech32 } from "../chain/decode.mjs"
import { NETWORKS } from "../chain/abi.mjs"
import { addressHex } from "../adapters/common.mjs"

const net = NETWORKS.preprod
const payment = (k: string, stake: string) => toBech32({ key: k.repeat(28), stake: stake.repeat(28) }, net)
const manifest = {
  referenceAddress: payment("11", "22"),
  drawReferenceRef: { txHash: "aa".repeat(32), outputIndex: 4 },
  verifierReferenceRef: { txHash: "aa".repeat(32), outputIndex: 5 },
}
const locked = manifest.drawReferenceRef.txHash + "#4"
const lockedVerifier = manifest.verifierReferenceRef.txHash + "#5"
const protectCarrier = (m: any, b: any) => protectReferences(m, b, net)
const participantReader = (m: any, c: any) => reader(m, c, net)
const buyer = addressHex(payment("33", "44"))
it("keeps the reference-script key and both references out of every browser quote", async () => {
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
    { receiveHex: addressHex(manifest.referenceAddress) },
    { utxoRefs: [locked] },
    { collateralRefs: [locked] },
    { utxoRefs: [lockedVerifier] },
    { collateralRefs: [lockedVerifier] },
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
it("allows references but never spending or collateralizing a reference script in a final body", () => {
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
    [locked, { addressHex: addressHex(manifest.referenceAddress) }],
    [manifest.drawReferenceRef.txHash + "#1", { addressHex: buyer }],
    [manifest.drawReferenceRef.txHash + "#2", { addressHex: buyer }],
  ])
  expect(() => checkCarrierInputs(manifest, body, live, net)).not.toThrow()
  for (const property of ["inputs", "collateral"])
    for (const n of [4, 5])
      expect(() => checkCarrierInputs(manifest, { ...body, [property]: () => [input(n)] }, live, net)).toThrow(
        /reference input/,
      )
  const requiredSigners = () => [{ toCore: () => "11".repeat(28) }]
  expect(() => checkCarrierInputs(manifest, { ...body, requiredSigners }, live, net)).toThrow(/reference input/)
  live.set(manifest.drawReferenceRef.txHash + "#2", { addressHex: addressHex(payment("11", "77")) })
  expect(() => checkCarrierInputs(manifest, body, live, net)).toThrow(/separate participant/)
})
