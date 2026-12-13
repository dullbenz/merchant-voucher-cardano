// Offline tests of the setup signing and chain-confirmation checks: a real
// MeshJS build with a throwaway key, synthetic chain readbacks. No provider.
import { describe, expect, it, beforeAll } from "vitest"
import { TxBuilder, MeshWallet, spend, output, deserializeAddress, signedKeyHashes, mConStr0, serializeData, DEFAULT_PROTOCOL_PARAMETERS, DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST } from "@meshsdk/core"
import { resolveTxHash } from "@meshsdk/core-cst"
import { parseBody, checkArtifact, classifyChain, neededKeys } from "./checks.mjs"
import { finalManifest } from "./verify.mjs"
import { v1Manifest } from "./setup.mjs"

const SCRIPT_ADDR = "addr_test1wzqpywu62c4h868zlhnjwcstvche4fmaka7nqmcepa885wgw5cvru"
const DATUM = serializeData(mConStr0([1]))
let wallet: any, addr: string, key: string, a: any, body: any

beforeAll(async () => {
  wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew() as string[] } })
  await wallet.init?.()
  addr = await wallet.getChangeAddress()
  key = deserializeAddress(addr).pubKeyHash
  const utxo = { input: { txHash: "11".repeat(32), outputIndex: 1 }, output: { address: addr, amount: [{ unit: "lovelace", quantity: "5000000" }] } }
  const b = new TxBuilder({ network: "preprod", params: DEFAULT_PROTOCOL_PARAMETERS, costModels: [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST], evaluator: null })
  const built: any = await b.build([spend.pubKey({ utxo }), output({ address: SCRIPT_ADDR, value: { lovelace: 1_500_000n }, datum: { type: "inline", data: { type: "CBOR", content: DATUM } } })], { payer: { changeAddress: addr, utxos: [utxo] } })
  body = parseBody(built.tx)
  a = {
    step: "S1-settings-launch", txHash: built.txHash, unsignedCborHex: built.tx, fee: String(built.fee), inputs: body.inputs,
    outputs: body.outputs.map((o: any) => ({ index: o.index, address: o.address, value: o.value, datumHex: o.datumHex })),
    expect: { [`${built.txHash}#0`]: { address: SCRIPT_ADDR, lovelace: "1500000", datumHex: DATUM } },
  }
})

describe("artifact bytes", () => {
  it("accepts bytes that are exactly what they declare", () => {
    expect(checkArtifact(a, { bootstrapAddress: addr }).problems).toEqual([])
    expect(body.txHash).toBe(a.txHash)
  })
  it("refuses a declared fee, hash, output, datum or change that the bytes do not have", () => {
    const bad = (patch: any) => checkArtifact({ ...a, ...patch }, { bootstrapAddress: addr }).problems.join("; ")
    expect(bad({ fee: "1" })).toMatch(/fee/)
    expect(bad({ txHash: "00".repeat(32) })).toMatch(/body hash/)
    expect(bad({ outputs: a.outputs.map((o: any, i: number) => i === 0 ? { ...o, value: { lovelace: "1500001" } } : o) })).toMatch(/output 0 differs/)
    expect(bad({ expect: { [`${a.txHash}#0`]: { address: SCRIPT_ADDR, lovelace: "1500000", datumHex: serializeData(mConStr0([2])) } } })).toMatch(/datum differs/)
    expect(checkArtifact(a, { bootstrapAddress: SCRIPT_ADDR }).problems.join(";")).toMatch(/not ADA-only change/)
    expect(bad({ unsignedCborHex: "00" })).toMatch(/do not decode/)
  })
  it("needs exactly the input's payment key", () => {
    expect(neededKeys(body, [addr])).toEqual([key])
    expect(() => neededKeys(body, [SCRIPT_ADDR])).toThrow(/not at a key address/)
  })
  it("signing adds exactly one witness and leaves the body hash and body unchanged", async () => {
    const signed = await wallet.signTx(a.unsignedCborHex, false, true)
    expect(resolveTxHash(signed)).toBe(a.txHash)
    expect(parseBody(signed)).toEqual(body)
    expect(await signedKeyHashes(signed)).toEqual([key])
  })
})

describe("chain readback", () => {
  const tip = { slot: 1000, height: 100 }
  const chainOuts = () => body.outputs.map((o: any) => ({ output_index: o.index, address: o.address, amount: Object.entries(o.value).map(([unit, quantity]) => ({ unit, quantity })), inline_datum: o.datumHex, reference_script_hash: null, consumed_by_tx: null, collateral: false }))
  const utxos = () => ({ inputs: body.inputs.map((r: string) => ({ tx_hash: r.split("#")[0], output_index: Number(r.split("#")[1]), collateral: false })), outputs: chainOuts() })
  const tx = (h: number, extra = {}) => ({ block: "bb".repeat(32), slot: 900, block_height: h, valid_contract: true, fees: body.fee, ...extra })

  it("confirmed only at depth >= 3 with exact outputs", () => {
    expect(classifyChain(body, { tx: tx(98), utxos: utxos(), tip }).status).toBe("confirmed")
    expect(classifyChain(body, { tx: tx(99), utxos: utxos(), tip })).toMatchObject({ status: "included", depth: 2 })
  })
  it("absent, expired, conflicting, failed or different is never confirmed", () => {
    expect(classifyChain(body, { tx: null, utxos: null, tip }).status).toBe("not_seen")
    expect(classifyChain({ ...body, invalidHereafter: "999" }, { tx: null, utxos: null, tip }).status).toBe("expired")
    expect(classifyChain(body, { tx: null, utxos: null, tip, inputsSpentElsewhere: true }).status).toBe("conflict")
    expect(classifyChain(body, { tx: tx(90, { valid_contract: false }), utxos: utxos(), tip }).status).toBe("failed")
    expect(classifyChain(body, { tx: tx(90, { fees: "1" }), utxos: utxos(), tip }).status).toBe("mismatch")
    const u = utxos(); u.outputs[0].inline_datum = "d87980"
    expect(classifyChain(body, { tx: tx(90), utxos: u, tip }).status).toBe("mismatch")
    const v = utxos(); v.outputs[0].amount[0].quantity = "1"
    expect(classifyChain(body, { tx: tx(90), utxos: v, tip }).status).toBe("mismatch")
    const w = utxos(); w.outputs.pop()
    expect(classifyChain(body, { tx: tx(90), utxos: w, tip }).status).toBe("mismatch")
  })
})

describe("final manifest gate", () => {
  it("is refused unless every step is confirmed", () => {
    const steps = ["S1-settings-launch", "S2-factory-bootstrap", "S3-draw-carrier"]
    const results = steps.map((step, i) => ({ step, status: i === 2 ? "included" : "confirmed" }))
    const { manifest, digest } = v1Manifest({ id: "x", drawPolicy: "21".repeat(28), factoryHash: "09".repeat(28), carrierRef: "ab".repeat(32) + "#0" })
    expect(() => finalManifest({ v1: manifest, manifestDigest: digest } as any, results, {} as any)).toThrow(/S3-draw-carrier is included, not confirmed/)
  })
})
