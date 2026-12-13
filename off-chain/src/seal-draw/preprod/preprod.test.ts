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
const OTHER = serializeAddressObj(pubKeyAddress("77".repeat(28)), 0)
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
describe.runIf(existsSync(blueprintPath))("offline setup estimate (default params, earlier measured exUnits)", () => {
  const CARRIER = serializeAddressObj(pubKeyAddress("55".repeat(28), "66".repeat(28)), 0)
  const WORKER = serializeAddressObj(pubKeyAddress("33".repeat(28), "44".repeat(28)), 0)
  const addrs = { network: "preprod", magic: 1, bootstrap: BOOT, worker: WORKER } as any
  const run = (f: bigint, extra: object = {}) => estimate({ addrs, carrierAddress: CARRIER, factorySeedLovelace: f, settingsSeedLovelace: 5_000_000n, blueprint: JSON.parse(readFileSync(blueprintPath, "utf8")), ...extra })
  it("95 + 5 tADA: exact fees, locked value, sizes and a reserve above 20 tADA", async () => {
    const r = await run(95_000_000n), b = r.budget
    expect(b.feesLovelace).toEqual({ S1: "310853", S2: "279810", S3: "839361", total: "1430024" })
    expect(b.lockedLovelace).toEqual({ settings: "1500000", factory: "2000000", carrier: "66718800", total: "70218800" })
    expect(b.changeLovelace.outputs.map((o: string) => o.split("=")[1])).toEqual(["3189147", "25162029"])
    expect(b.changeLovelace.total).toBe("28351176")
    expect(BigInt(b.feesLovelace.total) + BigInt(b.lockedLovelace.total) + BigInt(b.changeLovelace.total)).toBe(100_000_000n)
    expect([b.minimumFundingLovelace, b.reserveFloorLovelace, b.reserveMarginLovelace]).toEqual(["71648824", "20000000", "8351176"])
    expect(b.bytesWithOneWitness).toEqual({ S1: 3297, S2: 2582, S3: 15543, limit: 16_384 })
    expect(b.collateralAtRiskLovelace).toEqual({ S1: "466280", S2: "419715" })
    // the reference script is at the dedicated carrier address; change stays with the bootstrap key
    const s3 = r.steps[2], [ref, e] = Object.entries(s3.expect)[0] as any
    expect(e.address).toBe(CARRIER)
    expect(s3.outputs.filter((o: any) => o.referenceScript).map((o: any) => o.address)).toEqual([CARRIER])
    expect(s3.outputs.filter((o: any) => !o.referenceScript).every((o: any) => o.address === BOOT && Object.keys(o.value).length === 1)).toBe(true)
    expect(r.draftManifest.drawReferenceAddress).toBe(CARRIER)
    expect(r.draftManifest.bootstrapAddress).toBe(BOOT)
    expect(`${r.draftManifest.drawReferenceRef.txHash}#${r.draftManifest.drawReferenceRef.outputIndex}`).toBe(ref)
    expect(r.draftManifest.schema).toBe("seal-draw/deployment/v1")
    expect(r.draftManifest.id).toBe("seal-draw-preprod-" + r.draftManifest.factoryHash.slice(0, 16))
    expect(r.draftManifest.v1.factoryUnit.endsWith(Buffer.from("SEALDRAW/v1/factory").toString("hex"))).toBe(true)
  }, 240_000)
  it("refuses 75 + 5 tADA: 8.351176 tADA is below the 20 tADA reserve", async () => {
    await expect(run(75_000_000n)).rejects.toThrow(/operator reserve 8351176 below 20000000/)
    await expect(run(75_000_000n, { reserveFloor: 0n })).resolves.toBeTruthy()
  }, 240_000)
  it("refuses a carrier held by the bootstrap or worker key, a script carrier, or a shared worker key", async () => {
    const key = (k: string, st?: string) => serializeAddressObj(st ? pubKeyAddress(k.repeat(28), st.repeat(28)) : pubKeyAddress(k.repeat(28)), 0)
    for (const c of [BOOT, key("11"), key("11", "99")]) await expect(run(95_000_000n, { carrierAddress: c })).rejects.toThrow(/bootstrap key/)
    for (const c of [WORKER, key("33")]) await expect(run(95_000_000n, { carrierAddress: c })).rejects.toThrow(/worker key/)
    await expect(run(95_000_000n, { carrierAddress: "addr_test1wqsjm4nmw8vcds8puqy6akurzuzqmzuneautdxvg0ql8ftsg4fhgd" })).rejects.toThrow(/key address/)
    await expect(run(95_000_000n, { carrierAddress: undefined })).rejects.toThrow(/key address/)
    await expect(estimate({ addrs: { ...addrs, worker: key("11", "88") }, carrierAddress: CARRIER, factorySeedLovelace: 95_000_000n, settingsSeedLovelace: 5_000_000n, blueprint: JSON.parse(readFileSync(blueprintPath, "utf8")) })).rejects.toThrow(/worker and bootstrap keys must differ/)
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
