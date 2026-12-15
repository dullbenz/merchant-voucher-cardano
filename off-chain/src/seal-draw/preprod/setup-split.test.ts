// Offline: split funding (two separately confirmed sends, e.g. 95 + 5 tADA
// from Lace) for the Preprod setup, next to the unchanged single-transaction
// mode. No provider, key or network.
import { describe, expect, it } from "vitest"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { serializeAddressObj, pubKeyAddress } from "@meshsdk/core"
import { estimate, fundingDepth, fundingMode, pickSeeds, pickSplitSeeds } from "./setup.mjs"
import { checkArtifact, STEPS } from "./checks.mjs"

const addr = (k: string, s?: string) => serializeAddressObj(s ? pubKeyAddress(k.repeat(28), s.repeat(28)) : pubKeyAddress(k.repeat(28)), 0)
const BOOT = addr("11", "22"), WORKER = addr("33", "44"), CARRIER = addr("55", "66"), LACE = addr("77", "88")
const F = "fa".repeat(32), S = "5e".repeat(32)
const out = (i: number, address: string, lovelace: number | string, extra: object = {}) =>
  ({ output_index: i, address, collateral: false, consumed_by_tx: null, amount: [{ unit: "lovelace", quantity: String(lovelace) }], inline_datum: null, data_hash: null, reference_script_hash: null, ...extra })
// A Lace send: one output to the bootstrap key plus Lace's own change.
const send = (lovelace: number, more: object[] = []) => ({ outputs: [out(0, BOOT, lovelace), out(1, LACE, 1_234_567_890), ...more] })

describe("split funding", () => {
  it("selects one ADA-only unspent output per designated transaction, by role", () => {
    expect(pickSplitSeeds({ factoryTx: F, settingsTx: S, factory: send(95_000_000), settings: send(5_000_000) }, BOOT))
      .toEqual({ factoryIndex: 0, settingsIndex: 0, total: 100_000_000n })
    // The bootstrap output need not be first.
    const settings = { outputs: [out(0, LACE, 9_000_000), out(1, BOOT, 5_000_000)] }
    expect(pickSplitSeeds({ factoryTx: F, settingsTx: S, factory: send(95_000_000), settings }, BOOT).settingsIndex).toBe(1)
  })
  it("refuses anything but exactly one clean unspent output, the right roles and the 100 tADA cap", () => {
    const pick = (factory: object, settings: object, txs = { factoryTx: F, settingsTx: S }) => () => pickSplitSeeds({ ...txs, factory, settings } as never, BOOT)
    expect(pick(send(95_000_000, [out(2, BOOT, 2_000_000)]), send(5_000_000))).toThrow(/exactly one output/)
    expect(pick({ outputs: [out(0, LACE, 95_000_000)] }, send(5_000_000))).toThrow(/found 0/)
    expect(pick(send(95_000_000), { outputs: [out(0, BOOT, 5_000_000, { amount: [{ unit: "lovelace", quantity: "5000000" }, { unit: "ab".repeat(28), quantity: "1" }] })] })).toThrow(/ADA-only/)
    expect(pick(send(95_000_000), { outputs: [out(0, BOOT, 5_000_000, { inline_datum: "d87980" })] })).toThrow(/ADA-only/)
    expect(pick(send(95_000_000), { outputs: [out(0, BOOT, 5_000_000, { reference_script_hash: "ab".repeat(28) })] })).toThrow(/ADA-only/)
    expect(pick({ outputs: [out(0, BOOT, 95_000_000, { consumed_by_tx: "99".repeat(32) })] }, send(5_000_000))).toThrow(/already spent/)
    expect(pick(send(95_000_000), send(4_999_999))).toThrow(/Settings seed below/)
    expect(pick(send(5_000_000), send(95_000_000))).toThrow(/larger than the Settings seed/)
    expect(pick(send(5_000_000), send(5_000_000))).toThrow(/larger/)
    expect(pick(send(95_000_001), send(5_000_000))).toThrow(/exceeds the cap/)
    expect(pick(send(95_000_000), send(5_000_000), { factoryTx: F, settingsTx: F })).toThrow(/different transactions/)
    expect(pick(send(95_000_000), send(5_000_000), { factoryTx: "zz", settingsTx: S })).toThrow(/64 hex/)
  })
  it("the CLI picks one mode and never mixes them", () => {
    expect(fundingMode({ fundingTx: F })).toEqual({ mode: "single", fundingTx: F })
    expect(fundingMode({ factoryFundingTx: F, settingsFundingTx: S })).toEqual({ mode: "split", factoryTx: F, settingsTx: S })
    expect(() => fundingMode({})).toThrow(/--funding-tx/)
    expect(() => fundingMode({ fundingTx: F, factoryFundingTx: F, settingsFundingTx: S })).toThrow(/not both/)
    expect(() => fundingMode({ factoryFundingTx: F })).toThrow(/both/)
    expect(() => fundingMode({ settingsFundingTx: S })).toThrow(/both/)
    expect(() => fundingMode({ factoryFundingTx: F, settingsFundingTx: F })).toThrow(/different/)
  })
  it("each funding transaction must be valid and at depth >= 3", () => {
    expect(fundingDepth({ block_height: 100, valid_contract: true }, 102)).toBe(3)
    expect(() => fundingDepth({ block_height: 100, valid_contract: true }, 101, "factory funding")).toThrow(/factory funding not confirmed \(depth 2/)
    expect(() => fundingDepth({ block_height: 100, valid_contract: false }, 110)).toThrow(/valid false/)
    expect(() => fundingDepth(null, 110, "Settings funding")).toThrow(/Settings funding not confirmed/)
  })
  it("single-transaction mode is unchanged", () => {
    const one = { outputs: [out(0, BOOT, 5_000_000), out(1, BOOT, 95_000_000), out(2, LACE, 1)] }
    expect(pickSeeds(one, BOOT)).toEqual({ factoryIndex: 1, settingsIndex: 0, total: 100_000_000n })
    expect(() => pickSeeds(send(95_000_000), BOOT)).toThrow(/exactly two outputs/)
  })
})

const blueprintPath = resolve(__dirname, "../../../../blueprint/plutus.json")
describe.runIf(existsSync(blueprintPath))("setup from split seeds (offline estimate)", async () => {
  const blueprint = existsSync(blueprintPath) ? JSON.parse(readFileSync(blueprintPath, "utf8")) : null
  const args = { addrs: { network: "preprod", magic: 1, bootstrap: BOOT, worker: WORKER }, carrierAddress: CARRIER, factorySeedLovelace: 95_000_000n, settingsSeedLovelace: 5_000_000n, blueprint }
  for (const release of [1, 2]) {
    it(`release ${release}: S1 spends only the Settings send, S2 only the factory send, S3 S2's change`, async () => {
      const r = await estimate({ ...args, fundingTx: F, settingsFundingTx: S, release })
      const [s1, s2, s3] = STEPS.map(s => r.steps.find((x: { step: string }) => x.step === s))
      expect(s1.inputs).toEqual([S + "#0"])
      expect(s2.inputs).toEqual([F + "#0"])
      expect(s3.inputs).toEqual([s2.txHash + "#" + s3.dependsOn[0].match(/#(\d+)/)[1]])
      expect(r.draftManifest.parameters.bootstrapRef).toEqual({ txHash: F, outputIndex: 0 })
      for (const s of [s1, s2, s3]) expect(checkArtifact(s, { bootstrapAddress: BOOT, carrierAddress: CARRIER }).problems).toEqual([])
      expect(BigInt(r.budget.changeLovelace.total)).toBeGreaterThanOrEqual(20_000_000n)
      // Split funding changes only the inputs, never what is built: same budget as one transaction.
      const single = await estimate({ ...args, release })
      expect(r.budget.lockedLovelace).toEqual(single.budget.lockedLovelace)
      expect(r.budget.bytesWithOneWitness).toEqual(single.budget.bytesWithOneWitness)
    })
  }
})
