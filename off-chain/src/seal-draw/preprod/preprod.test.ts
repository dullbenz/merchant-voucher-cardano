// Offline checks of the Preprod setup harness. No provider call is made:
// constructing the provider does not touch the network.
import { describe, expect, it } from "vitest"
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { serializeData } from "@meshsdk/core"
import { parseEnv, openProvider, PINNED } from "./connect.mjs"
import { v1Manifest, manifestDigest, settingsCurrent, SETTINGS_PARAMS, BOOTSTRAP_BUDGET, MIN_SETTINGS_SEED, pickSeeds, estimate } from "./setup.mjs"
import { readFileSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import { serializeAddressObj, pubKeyAddress } from "@meshsdk/core"
import { protocolSettingsData, DEFAULT_PARAMS } from "../../settings.ts"
import { publicManifest, pin } from "../adapters/wire.mjs"
import { manifestDigest as serviceDigest } from "../service/manifest.ts"
import { PREPROD } from "../service/identity.ts"
import { FACTORY_TOKEN_HEX } from "../chain/abi.mjs"

const envFile = (text: string, mode = 0o600) => {
  const f = join(mkdtempSync(join(tmpdir(), "sd-env-")), "provider.env")
  writeFileSync(f, text); chmodSync(f, mode); return f
}

describe("provider connection", () => {
  it("parses KEY=value lines only", () => {
    expect(parseEnv("# c\nA=1\n B = 'x y' \nbad line\nC=\"q\"")).toEqual({ A: "1", B: "x y", C: "q" })
  })
  it("refuses a group-readable env file, a non-Preprod network and a missing key", () => {
    expect(() => openProvider(envFile("CARDANO_NETWORK=preprod\nDEMETER_API_KEY=abcdefgh123", 0o640))).toThrow(/owner-only/)
    expect(() => openProvider(envFile("CARDANO_NETWORK=preview\nDEMETER_API_KEY=abcdefgh123"))).toThrow(/not preprod/)
    expect(() => openProvider(envFile("CARDANO_NETWORK=preprod\n"))).toThrow(/missing/)
    expect(() => openProvider("")).toThrow(/explicit --env-file/)
  })
  it("never submits and scrubs the key from any text", () => {
    const { provider, scrub } = openProvider(envFile("CARDANO_NETWORK=preprod\nDEMETER_API_KEY=secretkey12345"))
    expect(() => (provider as any).submitTx("00")).toThrow(/submission is disabled/)
    expect("submitTx" in (provider as any)).toBe(false)
    const t = scrub("GET https://secretkey12345.cardano-preprod.blockfrost-m1.demeter.run/api/v0/x failed; key secretkey12345")
    expect(t).not.toMatch(/secretkey12345|demeter\.run/)
  })
  it("pins the same identity as the service", () => {
    expect(PINNED.magic).toBe(PREPROD.magic)
    expect(PINNED.systemStart).toBe(PREPROD.systemStart)
    expect(PINNED.block).toEqual(PREPROD.pinnedBlock)
  })
})

describe("setup plan constants", () => {
  it("the pilot Settings value is the one src/settings.ts and the validator use", () => {
    expect(SETTINGS_PARAMS).toEqual(DEFAULT_PARAMS)
    expect(serializeData(settingsCurrent())).toBe(serializeData(protocolSettingsData(DEFAULT_PARAMS)))
    expect(serializeData(settingsCurrent({ ...DEFAULT_PARAMS, pauseNewDraws: true }))).toBe(serializeData(protocolSettingsData({ ...DEFAULT_PARAMS, pauseNewDraws: true })))
  })
})

const BOOT = serializeAddressObj(pubKeyAddress("11".repeat(28), "22".repeat(28)), 0)
const OTHER = serializeAddressObj(pubKeyAddress("33".repeat(28)), 0)
const out = (i: number, lovelace: number, extra: object = {}, address = BOOT) =>
  ({ output_index: i, address, amount: [{ unit: "lovelace", quantity: String(lovelace) }], collateral: false, inline_datum: null, data_hash: null, reference_script_hash: null, consumed_by_tx: null, ...extra })

describe("bootstrap funding (pickSeeds)", () => {
  it("takes the larger bootstrap output as the factory seed and the smaller as the Settings seed, in any order", () => {
    expect(pickSeeds({ outputs: [out(0, 5e6), out(1, 75e6), out(2, 50e6, {}, OTHER)] }, BOOT)).toEqual({ factoryIndex: 1, settingsIndex: 0, total: 80_000_000n })
    expect(pickSeeds({ outputs: [out(3, 90e6), out(7, 5e6)] }, BOOT)).toEqual({ factoryIndex: 3, settingsIndex: 7, total: 95_000_000n })
  })
  it("refuses anything but exactly two unspent ADA-only bootstrap outputs within the cap", () => {
    expect(() => pickSeeds({ outputs: [out(0, 80e6)] }, BOOT)).toThrow(/exactly two/)
    expect(() => pickSeeds({ outputs: [out(0, 70e6), out(1, 5e6), out(2, 5e6)] }, BOOT)).toThrow(/exactly two/)
    expect(() => pickSeeds({ outputs: [out(0, 75e6), out(1, 4_999_999)] }, BOOT)).toThrow(/Settings seed below/)
    expect(() => pickSeeds({ outputs: [out(0, 96e6), out(1, 5e6)] }, BOOT)).toThrow(/exceeds the cap/)
    expect(() => pickSeeds({ outputs: [out(0, 75e6, { consumed_by_tx: "ab".repeat(32) }), out(1, 5e6)] }, BOOT)).toThrow(/already spent/)
    expect(() => pickSeeds({ outputs: [out(0, 75e6, { inline_datum: "00" }), out(1, 5e6)] }, BOOT)).toThrow(/ADA-only/)
    expect(() => pickSeeds({ outputs: [out(0, 75e6, { amount: [{ unit: "lovelace", quantity: "75000000" }, { unit: "ab".repeat(28), quantity: "1" }] }), out(1, 5e6)] }, BOOT)).toThrow(/ADA-only/)
    // a collateral-return output to the bootstrap key is not a seed
    expect(pickSeeds({ outputs: [out(0, 75e6), out(1, 5e6), out(2, 9e6, { collateral: true })] }, BOOT).total).toBe(80_000_000n)
    expect(MIN_SETTINGS_SEED).toBe(5_000_000n)
    expect(BOOTSTRAP_BUDGET).toBe(100_000_000n)
  })
})

const blueprintPath = resolve(__dirname, "../../../../blueprint/plutus.json")
describe.runIf(existsSync(blueprintPath))("offline setup estimate (default params, legacy measured exUnits)", () => {
  it("an 80 tADA bootstrap (75 + 5) balances: fees + locked + change = funding", async () => {
    const bp = JSON.parse(readFileSync(blueprintPath, "utf8"))
    const r = await estimate({ addrs: { network: "preprod", magic: 1, bootstrap: BOOT } as any, factorySeedLovelace: 75_000_000n, settingsSeedLovelace: 5_000_000n, blueprint: bp })
    const b = r.budget
    expect(BigInt(b.feesLovelace.total) + BigInt(b.lockedLovelace.total) + BigInt(b.changeLovelace.total)).toBe(80_000_000n)
    expect(b.lockedLovelace.settings).toBe("1500000")
    expect(b.lockedLovelace.factory).toBe("2000000")
    expect(r.draftManifest.schema).toBe("seal-draw/deployment/v1")
    expect(r.draftManifest.id).toMatch(/^seal-draw-preprod-[0-9a-f]{16}$/)
    expect(r.draftManifest.v1.factoryUnit.endsWith(Buffer.from("SEALDRAW/v1/factory").toString("hex"))).toBe(true)
    expect(r.steps.map(s => s.step)).toEqual(["S1-settings-launch", "S2-factory-bootstrap", "S3-draw-carrier"])
    expect(r.steps[2].bytesWithOneWitness).toBeLessThanOrEqual(16_384)
  }, 240_000)
})

describe("frozen v1 manifest", () => {
  const policy = "21".repeat(28), factory = "09".repeat(28), ref = "ab".repeat(32) + "#0"
  const { manifest, digest } = v1Manifest({ id: "seal-draw-preprod-" + factory.slice(0,16), drawPolicy: policy, factoryHash: factory, carrierRef: ref })
  it("has the field forms the frozen v1 pin checks require (factory unit under SEALDRAW/v1)", () => {
    expect(manifest.scriptHex).toBe("70" + policy)
    expect(manifest.factoryHex).toMatch(/^70[0-9a-f]{56}$/)
    expect(manifest.factoryUnit).toBe(manifest.factoryHex.slice(2) + Buffer.from("SEALDRAW/v1/factory").toString("hex"))
    expect(manifest.factoryUnit).toBe(factory + FACTORY_TOKEN_HEX)
    expect(manifest.scriptRefs).toEqual([ref])
    expect(manifest.preset).toEqual({ id: "1", price: "5000000", receiptAda: "3000000", seed: "3000000", potReserve: "8000000", rootReserve: "3000000", capacity: 8, saleSeconds: 900, sealSeconds: 180, refundSeconds: 7200, iterations: 1024 })
  })
  it("the setup, chain adapter and HTTP service pin the same release", () => {
    const m = { id: manifest.id, drawPolicy: policy, factoryHash: factory, drawReferenceRef: { txHash: ref.slice(0,64), outputIndex: 0 } }
    expect(publicManifest(m)).toEqual(manifest)
    expect(pin(m)).toBe(digest)
    expect(serviceDigest(manifest)).toBe(digest)
    expect(pin({ ...m, drawReferenceRef: { ...m.drawReferenceRef, outputIndex: 1 } })).not.toBe(digest)
  })
  it("digest: SHA-256 of compact JSON with recursively sorted keys", () => {
    const sorted = (x: any): any => Array.isArray(x) ? x.map(sorted) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map(k => [k, sorted(x[k])])) : x
    expect(digest).toBe(createHash("sha256").update(JSON.stringify(sorted(manifest))).digest("hex"))
    expect(manifestDigest({ ...manifest, scriptRefs: ["cd".repeat(32) + "#0"] })).not.toBe(digest)
  })
})
