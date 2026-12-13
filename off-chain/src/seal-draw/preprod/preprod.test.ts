// Offline checks of the Preprod setup harness. No provider call is made:
// constructing the provider does not touch the network.
import { describe, expect, it } from "vitest"
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { serializeData } from "@meshsdk/core"
import { parseEnv, openProvider, PINNED } from "./connect.mjs"
import { v1Manifest, manifestDigest, settingsCurrent, SETTINGS_PARAMS, FUNDING, BOOTSTRAP_BUDGET } from "./setup.mjs"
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
  it("funding is exactly 100 tADA to bootstrap and 80 to worker; the budget caps the bootstrap", () => {
    const sum = (r: string) => FUNDING.outputs.filter(o => o.role === r).reduce((n, o) => n + o.lovelace, 0n)
    expect(sum("bootstrap")).toBe(100_000_000n)
    expect(sum("worker")).toBe(80_000_000n)
    expect(BOOTSTRAP_BUDGET).toBe(100_000_000n)
  })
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
