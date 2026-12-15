// Offline checks of the setup harness: provider connection, the Settings
// value, the funding rules, the release timing and the offline estimate on
// both networks. No provider call is made: constructing the provider does
// not touch the network.
import { describe, expect, it } from "vitest"
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { serializeData, serializeAddressObj, pubKeyAddress } from "@meshsdk/core"
import { parseEnv, openProvider, IDENTITIES as HOST } from "./connect.mjs"
import {
  settingsCurrent, SETTINGS_PARAMS, OPERATOR_RESERVE, pickSeed, fundingTxArg, adaUp, estimate, estimateMinimum,
  releaseTiming, applyDelayOf, keygen, readAddresses, KEY_ROLES,
} from "./setup.mjs"
import { protocolSettingsData } from "../../settings.ts"
import { decodeDatum } from "../chain/decode.mjs"
import { BOUNDS, TIMING } from "../chain/abi.mjs"
import { IDENTITIES as SERVICE } from "../service/identity.ts"
import { pin } from "../adapters/wire.mjs"

const envFile = (text: string, mode = 0o600) => {
  const f = join(mkdtempSync(join(tmpdir(), "sd-env-")), "provider.env")
  writeFileSync(f, text); chmodSync(f, mode); return f
}

describe("provider connection", () => {
  it("parses KEY=value lines only", () => {
    expect(parseEnv("# c\nA=1\n B = 'x y' \nbad line\nC=\"q\"")).toEqual({ A: "1", B: "x y", C: "q" })
  })
  it("refuses a group-readable env file, another network, an unknown network and a missing key", () => {
    expect(() => openProvider(envFile("CARDANO_NETWORK=preprod\nDEMETER_API_KEY=abcdefgh123", 0o640), "preprod")).toThrow(/owner-only/)
    expect(() => openProvider(envFile("CARDANO_NETWORK=preview\nDEMETER_API_KEY=abcdefgh123"), "preprod")).toThrow(/not preprod/)
    expect(() => openProvider(envFile("CARDANO_NETWORK=preprod\nDEMETER_API_KEY=abcdefgh123"), "mainnet")).toThrow(/not mainnet/)
    expect(() => openProvider(envFile("CARDANO_NETWORK=preview\nDEMETER_API_KEY=abcdefgh123"), "preview")).toThrow(/unknown network/)
    expect(() => openProvider(envFile("CARDANO_NETWORK=preprod\n"), "preprod")).toThrow(/missing/)
    expect(() => openProvider("", "preprod")).toThrow(/explicit --env-file/)
  })
  it("never submits and scrubs the key from any text, on either network", () => {
    for (const n of ["preprod", "mainnet"]) {
      const { provider, scrub } = openProvider(envFile(`CARDANO_NETWORK=${n}\nDEMETER_API_KEY=secretkey12345`), n)
      expect(() => (provider as any).submitTx("00")).toThrow(/submission is disabled/)
      expect("submitTx" in (provider as any)).toBe(false)
      const t = scrub(`GET https://secretkey12345.cardano-${n}.blockfrost-m1.demeter.run/api/v0/x failed; key secretkey12345`)
      expect(t).not.toMatch(/secretkey12345|demeter\.run/)
    }
  })
  it("pins the same identities as the service", () => {
    for (const n of ["preprod", "mainnet"] as const) {
      expect(HOST[n].magic).toBe(SERVICE[n].magic)
      expect(HOST[n].systemStart).toBe(SERVICE[n].systemStart)
      expect(HOST[n].block).toEqual(SERVICE[n].pinnedBlock)
    }
  })
})

describe("setup plan constants", () => {
  it("initial Settings are the validator's hard bounds, unpaused, in the encoding src/settings.ts and the decoder use", () => {
    expect(SETTINGS_PARAMS).toEqual({ pauseNewDraws: false, minSaleMs: 600_000, maxSaleMs: 2_592_000_000, minTicketPrice: 1_000_000 })
    expect(BigInt(SETTINGS_PARAMS.minSaleMs)).toBe(BOUNDS.minSaleMs)
    expect(BigInt(SETTINGS_PARAMS.minTicketPrice)).toBe(BOUNDS.minPrice)
    expect(serializeData(settingsCurrent())).toBe(serializeData(protocolSettingsData(SETTINGS_PARAMS)))
    const datum = serializeData({ alternative: 0, fields: [settingsCurrent(), { alternative: 1, fields: [] }, { alternative: 1, fields: [] }] } as any)
    expect(decodeDatum("settings", datum)).toEqual({ pauseNewDraws: false, minSaleMs: 600_000n, maxSaleMs: 2_592_000_000n, minTicketPrice: 1_000_000n })
  })
  it("timing: production on mainnet always; staging overrides only on preprod, all three, whole seconds", () => {
    expect(releaseTiming("mainnet")).toEqual(TIMING)
    expect(releaseTiming("preprod")).toEqual(TIMING)
    expect(() => releaseTiming("mainnet", { sealMs: "60000", settleMs: "600000", iterations: "1000" })).toThrow(/production timing/)
    expect(releaseTiming("preprod", { sealMs: "60000", settleMs: "600000", iterations: "1000" })).toEqual({ sealMs: 60_000n, settleMs: 600_000n, iterations: 1000n })
    expect(() => releaseTiming("preprod", { sealMs: "60000" })).toThrow(/all of/)
    expect(() => releaseTiming("preprod", { sealMs: "60500", settleMs: "600000", iterations: "1000" })).toThrow(/whole seconds/)
    expect(() => releaseTiming("preprod", { sealMs: "0", settleMs: "600000", iterations: "1000" })).toThrow(/positive/)
  })
  it("Settings apply delay: one day on mainnet (only longer allowed), immediate on preprod", () => {
    expect(applyDelayOf("mainnet")).toBe(86_400_000)
    expect(applyDelayOf("preprod")).toBe(0)
    expect(applyDelayOf("mainnet", "172800000")).toBe(172_800_000)
    expect(() => applyDelayOf("mainnet", "0")).toThrow(/one-day/)
    expect(() => applyDelayOf("preprod", "-1")).toThrow(/whole number/)
  })
})

const BOOT = serializeAddressObj(pubKeyAddress("11".repeat(28), "22".repeat(28)), 0)
const OTHER = serializeAddressObj(pubKeyAddress("77".repeat(28)), 0)
const out = (i: number, lovelace: number, extra: object = {}, address = BOOT) =>
  ({ output_index: i, address, amount: [{ unit: "lovelace", quantity: String(lovelace) }], collateral: false, inline_datum: null, data_hash: null, reference_script_hash: null, consumed_by_tx: null, ...extra })

describe("bootstrap funding: one transfer (pickSeed)", () => {
  it("takes the one ADA-only output to the bootstrap key, of any amount, wherever it is in the transaction", () => {
    expect(pickSeed({ outputs: [out(0, 50e6, {}, OTHER), out(1, 108e6)] }, BOOT)).toEqual({ outputIndex: 1, lovelace: 108_000_000n })
    expect(pickSeed({ outputs: [out(3, 1)] }, BOOT)).toEqual({ outputIndex: 3, lovelace: 1n })
    expect(pickSeed({ outputs: [out(0, 5_000_000_000_000)] }, BOOT).lovelace).toBe(5_000_000_000_000n)
    // a collateral-return output to the bootstrap key is not the transfer
    expect(pickSeed({ outputs: [out(0, 108e6), out(1, 9e6, { collateral: true })] }, BOOT).outputIndex).toBe(0)
  })
  it("refuses none, two or more outputs to the bootstrap key, a spent one, or one that is not ADA-only", () => {
    expect(() => pickSeed({ outputs: [out(0, 80e6, {}, OTHER)] }, BOOT)).toThrow(/exactly one output .*found 0/)
    expect(() => pickSeed({ outputs: [out(0, 103e6), out(1, 5e6)] }, BOOT)).toThrow(/exactly one output .*found 2/)
    expect(() => pickSeed({ outputs: [out(0, 75e6, { consumed_by_tx: "ab".repeat(32) })] }, BOOT)).toThrow(/already spent/)
    expect(() => pickSeed({ outputs: [out(0, 75e6, { inline_datum: "00" })] }, BOOT)).toThrow(/ADA-only/)
    expect(() => pickSeed({ outputs: [out(0, 75e6, { reference_script_hash: "ab".repeat(28) })] }, BOOT)).toThrow(/ADA-only/)
    expect(() => pickSeed({ outputs: [out(0, 75e6, { amount: [{ unit: "lovelace", quantity: "75000000" }, { unit: "ab".repeat(28), quantity: "1" }] })] }, BOOT)).toThrow(/ADA-only/)
    expect(() => fundingTxArg(undefined)).toThrow(/--funding-tx/)
    expect(fundingTxArg("ab".repeat(32))).toBe("ab".repeat(32))
    expect(OPERATOR_RESERVE).toBe(20_000_000n)
    expect([adaUp(107_986_812n), adaUp(108_000_000n), adaUp(1n)]).toEqual([108n, 108n, 1n])
  })
})

describe("keygen", () => {
  it("writes owner-only mnemonics and the addresses of every role for the network, and never replaces a key", async () => {
    expect(KEY_ROLES).toEqual(["bootstrap", "reference", "worker"])
    for (const [n, prefix] of [["preprod", "addr_test1"], ["mainnet", "addr1"]] as const) {
      const dir = join(mkdtempSync(join(tmpdir(), "sd-keys-")), "keys")
      const r = await keygen({ network: n, role: "bootstrap", keysDir: dir })
      expect(r.address.startsWith(prefix)).toBe(true)
      expect(statSync(join(dir, "bootstrap.mnemonic")).mode & 0o777).toBe(0o600)
      expect(readFileSync(join(dir, "bootstrap.mnemonic"), "utf8").trim().split(/\s+/).length).toBe(24)
      expect(JSON.stringify(r)).not.toMatch(/mnemonic|words/)
      expect(() => readAddresses(dir, n)).toThrow(/no reference key/)
      const ref = await keygen({ network: n, role: "reference", keysDir: dir })
      const worker = await keygen({ network: n, role: "worker", keysDir: dir })
      expect(statSync(join(dir, "reference.mnemonic")).mode & 0o777).toBe(0o600)
      const a = readAddresses(dir, n)
      expect([a.bootstrap, a.reference, a.worker]).toEqual([r.address, ref.address, worker.address])
      expect(new Set([a.bootstrap, a.reference, a.worker]).size).toBe(3)
      expect(statSync(join(dir, "addresses.json")).mode & 0o777).toBe(0o600)
      expect(() => readAddresses(dir, n === "mainnet" ? "preprod" : "mainnet")).toThrow(/not (preprod|mainnet) keys/)
      for (const role of KEY_ROLES) await expect(keygen({ network: n, role, keysDir: dir })).rejects.toThrow(/already exists/)
      await expect(keygen({ network: n === "mainnet" ? "preprod" : "mainnet", role: "worker", keysDir: join(dir) })).rejects.toThrow(/is for|already exists/)
      await expect(keygen({ network: n, role: "intake", keysDir: dir })).rejects.toThrow(/--role/)
    }
  })
  it("refuses a keys directory whose reference key is the bootstrap key", () => {
    const dir = mkdtempSync(join(tmpdir(), "sd-keys-")); chmodSync(dir, 0o700)
    const B = serializeAddressObj(pubKeyAddress("11".repeat(28), "22".repeat(28)), 0)
    writeFileSync(join(dir, "addresses.json"), JSON.stringify({ network: "preprod", magic: 1, bootstrap: B, reference: serializeAddressObj(pubKeyAddress("11".repeat(28)), 0) }))
    expect(() => readAddresses(dir, "preprod")).toThrow(/bootstrap key/)
  })
})

const blueprintPath = resolve(__dirname, "../../../../blueprint/plutus.json")
describe.runIf(existsSync(blueprintPath))("offline setup estimate (default params = live fee parameters, local evaluation)", () => {
  const blueprint = existsSync(blueprintPath) ? JSON.parse(readFileSync(blueprintPath, "utf8")) : null
  const on = (n: "preprod" | "mainnet") => {
    const id = n === "mainnet" ? 1 : 0
    const a = (k: string, s?: string) => serializeAddressObj(s ? pubKeyAddress(k.repeat(28), s.repeat(28)) : pubKeyAddress(k.repeat(28)), id)
    return { a, addrs: { network: n, magic: n === "mainnet" ? 764824073 : 1, bootstrap: a("11", "22"), reference: a("55", "66"), worker: a("33", "44") } as any }
  }
  const run = (n: "preprod" | "mainnet", seed: bigint, extra: object = {}) => estimate({ network: n, addrs: on(n).addrs, seedLovelace: seed, blueprint, ...extra })
  for (const n of ["preprod", "mainnet"] as const) {
    it(`${n}: the exact minimum transfer leaves exactly the reserve; one lovelace less is refused with the shortfall`, async () => {
      const m = await estimateMinimum({ network: n, addrs: on(n).addrs, blueprint })
      const b = m.plan.budget
      expect(BigInt(b.changeLovelace.total)).toBe(OPERATOR_RESERVE)
      expect(m.need).toBe(BigInt(b.spentLovelace) + OPERATOR_RESERVE)
      expect(m.report.minimumLovelace).toBe(String(m.need))
      expect(m.report.sendWholeAda).toBe(`${adaUp(m.need)} ${n === "mainnet" ? "ADA" : "tADA"}`)
      expect(BigInt(m.report.remainsIfSendWholeAdaLovelace)).toBe(adaUp(m.need) * 1_000_000n - BigInt(b.spentLovelace))
      expect(m.report.recoverable.map((r: any) => r.item)).toEqual(["reserve (bootstrap change)", "Settings output", "draw reference output", "verifier reference output", "factory output", "verifier registration deposit"])
      // Every lovelace is accounted for: fees + locked + reserve.
      expect(BigInt(b.feesLovelace.total) + BigInt(b.lockedLovelace.total) + OPERATOR_RESERVE).toBe(m.need)
      await expect(run(n, m.need - 1n)).rejects.toThrow(/short by 1 lovelace/)
      // No cap: a large transfer leaves the rest with the bootstrap key.
      const big = await run(n, 10_000_000_000n)
      expect(BigInt(big.budget.changeLovelace.total)).toBe(10_000_000_000n - BigInt(big.budget.spentLovelace))
    }, 240_000)
    it(`${n}, 120 ADA: balances exactly, fits every transaction, places both reference scripts at the reference key`, async () => {
      const { addrs } = on(n)
      const r = await run(n, 120_000_000n), b = r.budget
      const sum = (o: Record<string, string>) => Object.entries(o).filter(([k]) => k !== "total").reduce((s, [, v]) => s + BigInt(v), 0n)
      expect(BigInt(b.feesLovelace.total)).toBe(sum(b.feesLovelace))
      expect(BigInt(b.lockedLovelace.total)).toBe(sum(b.lockedLovelace))
      expect(BigInt(b.feesLovelace.total) + BigInt(b.lockedLovelace.total) + BigInt(b.changeLovelace.total)).toBe(120_000_000n)
      expect([b.lockedLovelace.registrationDeposit, b.lockedLovelace.factory]).toEqual(["2000000", "2000000"])
      expect(BigInt(b.lockedLovelace.drawReference)).toBeGreaterThan(BigInt(b.scriptBytes.draw) * 4310n)
      expect(BigInt(b.lockedLovelace.verifierReference)).toBeGreaterThan(BigInt(b.scriptBytes.verifier) * 4310n)
      for (const s of ["S1", "S2", "S3", "S4", "S5"]) expect(b.bytesWithOneWitness[s]).toBeLessThanOrEqual(16_384)
      for (const s of r.steps.slice(2, 4)) {
        expect(s.outputs.filter((o: any) => o.referenceScript).map((o: any) => o.address)).toEqual([addrs.reference])
        expect(s.outputs.filter((o: any) => !o.referenceScript).every((o: any) => o.address === addrs.bootstrap && Object.keys(o.value).length === 1)).toBe(true)
      }
      // Collateral is the key input each script step spends; its return goes to the bootstrap key.
      for (const s of [r.steps[0], r.steps[1], r.steps[4]]) {
        expect(s.collateral.inputs).toEqual(s.inputs)
      }
      const d = r.draftManifest
      expect(d.schema).toBe("sealdraw/deployment/v3")
      expect([d.network, d.id, d.referenceAddress, d.bootstrapAddress]).toEqual([n, `sealdraw-${n}-${d.factoryHash.slice(0, 16)}`, addrs.reference, addrs.bootstrap])
      expect(d.timing).toEqual({ sealMs: "600000", settleMs: "43200000", iterations: "1600000000" })
      expect(d.manifestDigest).toBe(pin(d))
      expect(r.steps[4].registration).toMatchObject({ scriptHash: d.verifierHash, deposit: "2000000" })
      expect(r.steps[4].registration.rewardAddress.startsWith(n === "mainnet" ? "stake1" : "stake_test1")).toBe(true)
      expect(d.factoryAddress.startsWith(n === "mainnet" ? "addr1" : "addr_test1")).toBe(true)
    }, 240_000)
  }
  it("the network changes the draw policy and the record", async () => {
    const [p, m] = await Promise.all([run("preprod", 120_000_000n), run("mainnet", 120_000_000n)])
    expect(p.draftManifest.drawPolicy).not.toBe(m.draftManifest.drawPolicy)
    expect(p.draftManifest.manifestDigest).not.toBe(m.draftManifest.manifestDigest)
  }, 240_000)
  it("refuses a reference address held by the bootstrap or worker key, a script, another network's, or none", async () => {
    const { a, addrs } = on("preprod")
    const withRef = (reference: any) => run("preprod", 120_000_000n, { addrs: { ...addrs, reference } })
    for (const c of [addrs.bootstrap, a("11"), a("11", "99")]) await expect(withRef(c)).rejects.toThrow(/bootstrap key/)
    for (const c of [addrs.worker, a("33")]) await expect(withRef(c)).rejects.toThrow(/worker key/)
    await expect(withRef("addr_test1wqsjm4nmw8vcds8puqy6akurzuzqmzuneautdxvg0ql8ftsg4fhgd")).rejects.toThrow(/key address/)
    await expect(withRef(on("mainnet").addrs.reference)).rejects.toThrow(/preprod key address/)
    await expect(withRef(undefined)).rejects.toThrow(/key address/)
  }, 240_000)
})
