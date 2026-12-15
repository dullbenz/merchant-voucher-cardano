// Offline S0 signer with a throwaway test-only phrase generated here. No
// provider, network or real key; nothing is submitted.
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MeshWallet, serializeAddressObj, pubKeyAddress, signedKeyHashes, deserializeAddress } from "@meshsdk/core"
import { ESTIMATE_BUDGETS, offlineBuilder } from "./setup.mjs"
import { buildRecovery, buildSplit } from "./splitter.mjs"
import { signRecord, verifyRecord } from "./s0-sign.mjs"

const addr = (k: string, s: string) => serializeAddressObj(pubKeyAddress(k.repeat(28), s.repeat(28)), 0)
const BOOT = addr("11", "22"), WORKER = addr("33", "44"), CARRIER = addr("55", "66"), OWNER = addr("77", "88"), PILOT_WORKER = addr("cc", "dd")
const T = "7a".repeat(32)
const newBuilder = () => offlineBuilder(ESTIMATE_BUDGETS.settings)

let keys: string, intake: string, addrs: Record<string, unknown>
async function wallet(words: string[]) {
  const w = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } })
  await w.init?.()
  return w.getChangeAddress()
}
beforeEach(async () => {
  keys = mkdtempSync(join(tmpdir(), "s0-keys-"))
  chmodSync(keys, 0o700)
  const words = MeshWallet.brew() as string[]
  intake = await wallet(words)
  writeFileSync(join(keys, "intake.mnemonic"), words.join(" ") + "\n", { mode: 0o600 })
  addrs = { network: "preprod", magic: 1, bootstrap: BOOT, worker: WORKER, intake }
  writeFileSync(join(keys, "addresses.json"), JSON.stringify(addrs), { mode: 0o600 })
})
afterEach(() => rmSync(keys, { recursive: true, force: true }))

const transfer = (lovelace: string) => ({ input: { txHash: T, outputIndex: 0 }, output: { address: intake, amount: [{ unit: "lovelace", quantity: lovelace }] } })
const workerRecord = (o: object = {}) => buildSplit({ transfer: transfer("82000000"), addrs, carrierAddress: CARRIER, authorizedLovelace: 81_000_000n, mode: "worker", peers: [PILOT_WORKER], newBuilder, ...o } as never)
const flags = { carrierAddress: CARRIER, authorizedLovelace: "81000000", peers: [PILOT_WORKER] }
const json = (r: object) => JSON.parse(JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? String(v) : v)))

describe("offline S0 signer (intake key)", () => {
  it("signs the reviewed worker-only S0 with exactly the intake key and leaves the body unchanged", async () => {
    const rec = json(await workerRecord())
    const r = await signRecord({ keysDir: keys, record: rec, ...flags })
    expect(r.txHash).toBe(rec.txHash)
    expect(await signedKeyHashes(r.signedCborHex)).toEqual([deserializeAddress(intake).pubKeyHash])
    expect(r.evidence).toMatchObject({ input: `${T}#0`, journal: "new", submitted: false })
    expect(r.evidence.outputs.slice(0, 2)).toEqual([{ index: 0, address: WORKER, lovelace: "75000000" }, { index: 1, address: WORKER, lovelace: "5000000" }])
    // Re-signing the identical body is harmless; a different body for the same input never is.
    expect((await signRecord({ keysDir: keys, record: rec, ...flags })).evidence.journal).toBe("same body")
    const other = json(await workerRecord({ recoveryAddress: OWNER, recoveryApproval: OWNER }))
    await expect(signRecord({ keysDir: keys, record: other, ...flags, recoveryApproval: OWNER })).rejects.toThrow(/already signed into/)
  })
  it("re-reviews from the keys and re-typed flags, not from the record's claims", async () => {
    const rec = json(await workerRecord())
    const v = (r: object, f: object = {}) => () => verifyRecord(r, { addrs, ...flags, ...f } as never)
    expect(v(rec)).not.toThrow()
    expect(v(rec, { authorizedLovelace: "90000000" })).toThrow(/authorized/)
    expect(v(rec, { carrierAddress: addr("56", "66") })).toThrow(/carrier/)
    expect(v(rec, { peers: [] })).toThrow(/peer/)
    expect(v({ ...rec, unsignedCborHex: json(await workerRecord({ transfer: transfer("90000000") })).unsignedCborHex })).toThrow(/hash/)
    // A record whose surplus goes elsewhere cannot claim the intake change.
    const sent = json(await workerRecord({ recoveryAddress: OWNER, recoveryApproval: OWNER }))
    expect(v({ ...sent, recoveryAddress: null, review: { ...sent.review, changeAddress: intake } })).toThrow(/surplus/)
    expect(v(sent)).toThrow(/approved/)
    expect(v(sent, { recoveryApproval: OWNER })).not.toThrow()
    // A different permitted transfer than the bytes spend.
    expect(v({ ...rec, review: { ...rec.review, transfer: { ...rec.review.transfer, ref: `${T}#3` } } })).toThrow(/exactly the transfer/)
    expect(v({ ...rec, review: { ...rec.review, transfer: { ...rec.review.transfer, lovelace: "83000000" } } })).toThrow(/surplus/)
  })
  it("testnet only, owner-only keys, the right phrase; nothing is journaled on refusal", async () => {
    const rec = json(await workerRecord())
    expect(() => verifyRecord(rec, { addrs: { ...addrs, network: "mainnet" }, ...flags } as never)).toThrow(/Preprod/)
    expect(() => verifyRecord({ ...rec, outputs: [...rec.outputs, { address: "addr1qxmainnet" }] }, { addrs, ...flags } as never)).toThrow(/testnet/)
    expect(() => verifyRecord(rec, { addrs, ...flags, peers: ["addr1qxmainnet"] } as never)).toThrow(/testnet/)
    writeFileSync(join(keys, "intake.mnemonic"), (MeshWallet.brew() as string[]).join(" "), { mode: 0o600 })
    await expect(signRecord({ keysDir: keys, record: rec, ...flags })).rejects.toThrow(/does not derive/)
    expect(existsSync(join(keys, "s0-journal")) ? readdirSync(join(keys, "s0-journal")) : []).toEqual([])
    chmodSync(keys, 0o755)
    await expect(signRecord({ keysDir: keys, record: rec, ...flags })).rejects.toThrow(/owner-only/)
  })
  it("signs a surplus recovery only to the re-approved owner address, from the recorded surplus", async () => {
    const s0 = json(await workerRecord())
    const surplus = s0.outputs[2].lovelace
    const change = { input: { txHash: s0.txHash, outputIndex: 2 }, output: { address: intake, amount: [{ unit: "lovelace", quantity: surplus }] } }
    const rec = json(await buildRecovery({ s0, change, addrs, carrierAddress: CARRIER, recoveryAddress: OWNER, recoveryApproval: OWNER, newBuilder }))
    await expect(signRecord({ keysDir: keys, record: rec, carrierAddress: CARRIER, authorizedLovelace: "" })).rejects.toThrow(/approved/)
    const r = await signRecord({ keysDir: keys, record: rec, carrierAddress: CARRIER, authorizedLovelace: "", recoveryApproval: OWNER })
    expect(r.evidence.input).toBe(`${s0.txHash}#2`)
    expect(r.evidence.outputs).toEqual([{ index: 0, address: OWNER, lovelace: String(BigInt(surplus) - BigInt(r.evidence.fee)) }])
  })
})
