// Offline tests for scripts/legacy/pause-settings.mjs: no chain, no real key.
import { describe, expect, it } from "vitest"
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  MeshWallet, TxBuilder, SLOT_CONFIG_NETWORK, DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST,
} from "@meshsdk/core"
import { proposeParts, proposalTiming } from "@contracts-library/meshjs"
import {
  EXPECTED_PARAMS, encodeSettingsDatum, decodeSettingsDatum, plannedDatum, checkNewDatum,
  checkCurrentParams, deriveSettings, checkAdminKey, readAddresses, openAdminWallet,
  summarizeTx, checkTx, paramsData, slotOf, timeOfSlot, ledgerOrder, paymentKeyHash,
} from "./pause-settings.mjs"

// The live Settings datum of both releases (Koios, 2026-12-15): unpaused, no proposal.
const ON_CHAIN = "d8799fd8799fd8799fd8798019ea601a9a7ec8001a001e8480ffffd87a80d87a80ff"
const UNPAUSED = { current: { ...EXPECTED_PARAMS }, pending: null }
const V2 = {
  settings: { policy: "a95c073857e4f854df61a16f42fd0819831da355f5f2818640111c90", name: "73657474696e6773", address: "addr_test1wz54cpec2lj0s4xlvxsk7shapqvcx8dr2h6l9qvxgqg3eyq2mj6e4" },
  bootstrapAddress: "addr_test1qqczxwg00yx508d6x7rjz4m4ewcfsv7jnfuuveu808xk33vu8u3sd0vshmrf0hp8h0v4a32f452haf5x239mmsqf9ddq6a0qly",
  seed: { txHash: "110bc11c53e0d789a1447d9dfec6c376d5b457ca0257669464b9fcb899b78559", outputIndex: 0 },
}
const V1 = {
  settings: { policy: "965ba716746cb24b3a9ed94b4cd7b06f65b0747e4d4c6bb14c363f56", name: "73657474696e6773", address: "addr_test1wzt9hfckw3ktyje6nmv5knxhkphktvr50ex5c6a3fsmr74skz883n" },
  bootstrapAddress: "addr_test1qq6t5s7a4h6ajsjjdqjaaun0vuuak79qkhjg8q82rpa9uv3yr4efqcuzggzamfn7qlrcg0y0h3z2eam3uj4tzs9qqecqrufa4h",
  seed: { txHash: "b67d45ecb878d514a8e4d8af67c2f184bcccefb42566e6b58c995d0a00f57d5c", outputIndex: 0 },
}

describe("Settings datum", () => {
  it("decodes the on-chain datum and round-trips it byte for byte", () => {
    expect(decodeSettingsDatum(ON_CHAIN)).toEqual(UNPAUSED)
    expect(encodeSettingsDatum(UNPAUSED)).toBe(ON_CHAIN)
  })
  it("round-trips a pending proposal", () => {
    const s = plannedDatum("propose", UNPAUSED, { applyAfter: 1_797_352_077_000 })
    expect(decodeSettingsDatum(encodeSettingsDatum(s))).toEqual(s)
    expect(s.pending.params).toEqual({ ...EXPECTED_PARAMS, pauseNewDraws: true })
  })
  it("refuses malformed datums", () => {
    expect(() => decodeSettingsDatum("d87980")).toThrow()
    // next set but next_apply None
    const bad = encodeSettingsDatum(UNPAUSED).replace(/d87a80d87a80ff$/, "d8799fd8799fd8799fd87a8019ea601a9a7ec8001a001e8480ffffffd87a80ff")
    expect(() => decodeSettingsDatum(bad)).toThrow(/disagree/)
  })
})

describe("planned change and refusals", () => {
  it("propose only adds the pending value; apply only flips the flag", () => {
    const proposed = plannedDatum("propose", UNPAUSED, { applyAfter: 1000 })
    expect(checkNewDatum("propose", UNPAUSED, proposed)).toEqual([])
    const applied = plannedDatum("apply", proposed)
    expect(applied).toEqual({ current: { ...EXPECTED_PARAMS, pauseNewDraws: true }, pending: null })
    expect(checkNewDatum("apply", proposed, applied)).toEqual([])
  })
  it("refuses to propose when already paused or a proposal is pending", () => {
    expect(() => plannedDatum("propose", { current: { ...EXPECTED_PARAMS, pauseNewDraws: true }, pending: null }, { applyAfter: 1 })).toThrow(/already paused/)
    const pending = plannedDatum("propose", UNPAUSED, { applyAfter: 1 })
    expect(() => plannedDatum("propose", pending, { applyAfter: 2 })).toThrow(/already pending/)
  })
  it("refuses to apply nothing, or a proposal that changes anything but the flag", () => {
    expect(() => plannedDatum("apply", UNPAUSED)).toThrow(/no pending/)
    const sneaky = { current: { ...EXPECTED_PARAMS }, pending: { params: { ...EXPECTED_PARAMS, pauseNewDraws: true, minTicketPrice: 1 }, applyAfter: 1 } }
    expect(() => plannedDatum("apply", sneaky)).toThrow(/not exactly/)
  })
  it("flags a new datum that changes more than allowed", () => {
    const wrong = { current: { ...EXPECTED_PARAMS, maxSaleMs: 1 }, pending: { params: { ...EXPECTED_PARAMS, pauseNewDraws: true }, applyAfter: 1 } }
    expect(checkNewDatum("propose", UNPAUSED, wrong)).toContain("propose changed the current params")
  })
  it("refuses current params other than the expected ones", () => {
    expect(checkCurrentParams(EXPECTED_PARAMS)).toEqual([])
    expect(checkCurrentParams({ ...EXPECTED_PARAMS, pauseNewDraws: true })).toEqual([])
    expect(checkCurrentParams({ ...EXPECTED_PARAMS, minSaleMs: 1 })).toHaveLength(1)
  })
})

describe("Settings params", () => {
  it("reproduce both manifests' policy and address from the launch seed and admin key", () => {
    for (const r of [V1, V2]) {
      const d = deriveSettings(r, [{ txHash: "00".repeat(32), outputIndex: 0 }, r.seed])
      expect(d.policy).toBe(r.settings.policy)
      expect(d.address).toBe(r.settings.address)
      expect(d.params.proposeAuth.hash).toBe(paymentKeyHash(r.bootstrapAddress))
      expect(d.params.applyDelay).toBe(0)
    }
  })
  it("refuse a wrong seed or admin key", () => {
    expect(() => deriveSettings(V2, [V1.seed])).toThrow(/reproduces/)
    expect(() => deriveSettings({ ...V2, bootstrapAddress: V1.bootstrapAddress }, [V2.seed])).toThrow(/reproduces/)
  })
  it("use Mesh's Preprod slot clock", () => {
    const c = SLOT_CONFIG_NETWORK.preprod
    expect(timeOfSlot(c.zeroSlot)).toBe(c.zeroTime)
    expect(slotOf(c.zeroTime + 1999)).toBe(c.zeroSlot + 1)
    expect(ledgerOrder(["a#10", "a#9", "0#3"])).toEqual(["0#3", "a#9", "a#10"])
  })
})

describe("keys directory (bootstrap.mnemonic + addresses.json)", () => {
  const makeKeys = async () => {
    const dir = mkdtempSync(join(tmpdir(), "pause-settings-keys-"))
    chmodSync(dir, 0o700)
    const words = MeshWallet.brew()
    const w = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } })
    await w.init?.()
    const address = await w.getChangeAddress()
    writeFileSync(join(dir, "bootstrap.mnemonic"), words.join(" ") + "\n", { mode: 0o600 })
    writeFileSync(join(dir, "addresses.json"), JSON.stringify({ network: "preprod", magic: 1, bootstrap: address }), { mode: 0o600 })
    return { dir, address }
  }
  it("accepts the layout and matches the key", async () => {
    const { dir, address } = await makeKeys()
    const addrs = readAddresses(dir)
    const admin = await openAdminWallet(dir)
    expect(admin.address).toBe(address)
    expect(JSON.stringify(admin)).not.toMatch(/mnemonic|words/)
    expect(checkAdminKey({ derivedAddress: admin.address, addressesBootstrap: addrs.bootstrap, authKeyHash: admin.keyHash })).toEqual([])
    expect(checkAdminKey({ derivedAddress: admin.address, addressesBootstrap: addrs.bootstrap, authKeyHash: paymentKeyHash(V1.bootstrapAddress) })).toHaveLength(2)
    expect(checkAdminKey({ derivedAddress: admin.address, addressesBootstrap: V2.bootstrapAddress, authKeyHash: admin.keyHash })).toHaveLength(2)
  })
  it("refuses a mnemonic others can read", async () => {
    const { dir } = await makeKeys()
    chmodSync(join(dir, "bootstrap.mnemonic"), 0o640)
    await expect(openAdminWallet(dir)).rejects.toThrow(/owner-only/)
  })
})

describe("transaction checks", () => {
  // An offline propose for a synthetic admin key against a synthetic Settings instance.
  it("pass for the planned propose, and refuse each forbidden change", async () => {
    const { settingsTypedScript, settingsScriptAddress } = await import("@contracts-library/meshjs")
    const { resolveScriptHash } = await import("@meshsdk/core")
    const w = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew() } })
    await w.init?.()
    const adminAddress = await w.getChangeAddress(), adminKeyHash = paymentKeyHash(adminAddress)
    const auth = { kind: "key", hash: adminKeyHash }
    const script = settingsTypedScript({ seedUtxo: { txHash: "11".repeat(32), outputIndex: 0 }, proposeAuth: auth, applyAuth: auth, applyDelay: 0, settingsTokenName: "73657474696e6773" })
    const policy = resolveScriptHash(script.code, script.version), settingsAddress = settingsScriptAddress(script, 0)
    const unit = policy + "73657474696e6773"
    const settingsUtxo = { input: { txHash: "22".repeat(32), outputIndex: 0 }, output: { address: settingsAddress, amount: [{ unit: "lovelace", quantity: "1500000" }, { unit, quantity: "1" }], plutusData: ON_CHAIN } }
    const adminUtxo = { input: { txHash: "33".repeat(32), outputIndex: 1 }, output: { address: adminAddress, amount: [{ unit: "lovelace", quantity: "25000000" }] } }
    const validFrom = timeOfSlot(141_668_697)
    const timing = proposalTiming({ validFrom, applyDelay: 0, ttlMs: 180_000 })
    const newState = plannedDatum("propose", UNPAUSED, { applyAfter: timing.nextApply })
    const parts = proposeParts({ script, settingsUtxo, datum: { current: paramsData(UNPAUSED.current), next: null, nextApply: null }, newValue: paramsData(newState.pending.params), validFrom, proposeAuth: auth, applyDelay: 0, ttlMs: 180_000 })
    const evaluator = { evaluateTx: async () => [{ tag: "SPEND", index: 0, budget: { mem: 139_431, steps: 55_166_616 } }] }
    const builder = new TxBuilder({ network: "preprod", params: DEFAULT_PROTOCOL_PARAMETERS, costModels: [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST], evaluator })
    const built = await builder.build(parts, { payer: { changeAddress: adminAddress, utxos: [adminUtxo] } })
    const s = summarizeTx(built.tx)
    const ctx = {
      step: "propose", settingsRef: "22".repeat(32) + "#0", settingsAddress, settingsValue: { lovelace: "1500000", [unit]: "1" }, settingsPolicy: policy,
      adminAddress, adminKeyHash, adminInputs: ["33".repeat(32) + "#1"], oldState: UNPAUSED, newState,
      expectedValidity: { invalidBefore: 141_668_697, invalidHereafter: 141_668_877 },
    }
    expect(checkTx(s, ctx)).toEqual([])

    const refuse = (patch, re) => expect(checkTx({ ...s, ...patch(s) }, ctx).join("; ")).toMatch(re)
    refuse(() => ({ fee: "1000000" }), /fee/)
    refuse(t => ({ inputs: [...t.inputs, "44".repeat(32) + "#0"] }), /neither Settings nor the admin/)
    refuse(t => ({ outputs: t.outputs.map(o => o.address === adminAddress ? { ...o, address: V2.bootstrapAddress } : o) }), /change must go to the admin key/)
    refuse(t => ({ outputs: t.outputs.map(o => o.address === settingsAddress ? { ...o, value: { lovelace: "1500000" } } : o) }), /value changed/)
    refuse(t => ({ outputs: t.outputs.map(o => o.address === settingsAddress ? { ...o, datumHex: encodeSettingsDatum({ ...newState, current: { ...EXPECTED_PARAMS, minSaleMs: 1 } }) } : o) }), /datum is not the planned one/)
    refuse(() => ({ mint: [[unit, "1"]] }), /mint/)
    refuse(() => ({ withdrawals: 1 }), /withdrawal/)
    refuse(() => ({ certificates: 1 }), /certificate/)
    refuse(t => ({ scriptHashes: [...t.scriptHashes, { kind: "native", hash: "ab".repeat(28) }] }), /scripts other than/)
    refuse(() => ({ requiredSigners: [paymentKeyHash(V2.bootstrapAddress)] }), /required signers/)
    refuse(() => ({ collateralReturn: { address: V2.bootstrapAddress, value: { lovelace: "1" } } }), /collateral return/)
    refuse(() => ({ validity: { invalidBefore: 141_668_697, invalidHereafter: 141_700_000 } }), /validity end/)
    expect(checkTx(s, { ...ctx, adminKeyHash: paymentKeyHash(V2.bootstrapAddress) }).join(";")).toMatch(/required signers/)
  })
})
