// Deterministic, offline: the V2 Preprod setup (S1 Settings, S2 referenced
// factory, S3 carrier) from unsigned artifacts to the record the release
// runtime accepts, with an independent rebuild from the blueprint. No
// provider, key or network; chain readback is synthesized from the bytes.
import { describe, expect, it } from "vitest"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { serializeAddressObj, pubKeyAddress, serializeData } from "@meshsdk/core"
import { estimate, releaseArg, MAX_TX_BYTES, WITNESS_ALLOWANCE } from "./setup.mjs"
import { checkArtifact, classifyChain, parseBody, STEPS } from "./checks.mjs"
import { finalManifest, rederive } from "./verify.mjs"
import { readRelease } from "./runtime.mjs"
import { releaseOf, context } from "../chain/plans.mjs"
import { factoryStateV2 } from "../chain/abi-v2.mjs"
import { pin } from "../adapters/wire.mjs"

const blueprintPath = resolve(__dirname, "../../../../blueprint/plutus.json")
const addr = (k: string, s?: string) => serializeAddressObj(s ? pubKeyAddress(k.repeat(28), s.repeat(28)) : pubKeyAddress(k.repeat(28)), 0)
const BOOT = addr("11", "22"), WORKER = addr("33", "44"), CARRIER = addr("55", "66")
const landed = (body: any, height: number) => ({
  tx: { block: (height % 256).toString(16).padStart(2, "0").repeat(32), block_height: height, slot: 141_600_000 + height, valid_contract: true, fees: body.fee },
  utxos: {
    inputs: body.inputs.map((r: string) => ({ tx_hash: r.split("#")[0], output_index: Number(r.split("#")[1]), collateral: false, reference: false })),
    outputs: body.outputs.map((o: any) => ({
      output_index: o.index, address: o.address, collateral: false, consumed_by_tx: null,
      amount: Object.entries(o.value).map(([unit, quantity]) => ({ unit, quantity })),
      inline_datum: o.datumHex, reference_script_hash: o.scriptHash,
    })),
  },
})

it("--release accepts only 1 or 2 and defaults to the pilot", () => {
  expect(releaseArg(undefined)).toBe(1)
  expect(releaseArg("2")).toBe(2)
  for (const bad of ["3", "v2", "0", "2 "]) expect(() => releaseArg(bad)).toThrow(/1 or 2/)
})

describe.runIf(existsSync(blueprintPath))("V2 Preprod setup (offline estimate)", async () => {
  const blueprint = existsSync(blueprintPath) ? JSON.parse(readFileSync(blueprintPath, "utf8")) : null
  const addrs = { network: "preprod", magic: 1, bootstrap: BOOT, worker: WORKER }
  const args = { addrs, carrierAddress: CARRIER, factorySeedLovelace: 95_000_000n, settingsSeedLovelace: 5_000_000n, blueprint }
  const v1 = blueprint && await estimate(args)
  const v2 = blueprint && await estimate({ ...args, release: 2 })
  const artifacts: any = v2 && Object.fromEntries(v2.steps.map((s: any) => [s.step, s]))
  const ctx = { bootstrapAddress: BOOT, carrierAddress: CARRIER }
  const confirmed = (depth = 3) => STEPS.map((s, i) => {
    const body = parseBody(artifacts[s].unsignedCborHex), h = 5_600_000 + 10 * i
    return { step: s, txHash: body.txHash, fee: body.fee, ...classifyChain(body, { ...landed(body, h), tip: { height: 5_600_020 + depth - 1, slot: 0 } }) }
  })
  const write = (m: object) => { const p = join(mkdtempSync(join(tmpdir(), "sd-v2-")), "m.json"); writeFileSync(p, JSON.stringify(m)); return p }

  it("reports the projected V2 setup: fees, locked value, reserve, sizes with one witness", () => {
    const b = v2.budget
    console.log("V2 setup estimate", JSON.stringify(b))
    expect(b.release).toBe(2)
    expect(BigInt(b.feesLovelace.total) + BigInt(b.lockedLovelace.total) + BigInt(b.changeLovelace.total)).toBe(100_000_000n)
    expect(BigInt(b.changeLovelace.total)).toBeGreaterThanOrEqual(20_000_000n)
    for (const k of ["S1", "S2", "S3"]) expect(b.bytesWithOneWitness[k]).toBeLessThanOrEqual(MAX_TX_BYTES)
    expect(b.bytesWithOneWitness.S3).toBe(artifacts["S3-draw-carrier"].bytes + WITNESS_ALLOWANCE)
    expect(b.appliedScriptBytes.draw).toBeGreaterThan(0)
  })
  it("S2 mints the V2 factory token with FactoryV2 {draw policy, preset 2} and no count or deadline", () => {
    const s2 = artifacts["S2-factory-bootstrap"]
    const [ref] = Object.keys(s2.expect)
    expect(s2.expect[ref].datumHex).toBe(serializeData(factoryStateV2({ drawPolicy: v2.draftManifest.drawPolicy })))
    expect(s2.factory.state).toEqual({ drawPolicy: v2.draftManifest.drawPolicy, preset: 2n })
    for (const s of STEPS) expect(checkArtifact(artifacts[s], ctx).problems).toEqual([])
  })
  it("the V2 draft names its release and pins the runtime's public manifest; V1's draft is unchanged", () => {
    const d = v2.draftManifest
    expect(releaseOf(d)).toBe(2)
    expect(d.presetIds).toEqual(["2"])
    expect(d.v1.preset.id).toBe("2")
    expect(d.v1.preset.capacity).toBe(2 ** 24)
    expect(pin(d)).toBe(d.manifestDigest)
    expect(context(d).presetId).toBe(2)
    // V1: no release block, preset 1, capacity 8, four-field factory datum.
    expect(v1.draftManifest.release).toBeUndefined()
    expect(v1.draftManifest.v1.preset).toMatchObject({ id: "1", capacity: 8 })
    expect(v1.budget.release).toBeUndefined()
    expect(v1.steps[1].factory.state).toHaveProperty("remaining")
    expect(pin(v1.draftManifest)).toBe(v1.draftManifest.manifestDigest)
    // Different families: nothing shared with the pilot.
    expect(d.drawPolicy).not.toBe(v1.draftManifest.drawPolicy)
    expect(d.factoryHash).not.toBe(v1.draftManifest.factoryHash)
  })
  it("confirmed at depth 3 and rebuilt from the blueprint: the runtime accepts the V2 record", () => {
    const m = finalManifest(v2.draftManifest, confirmed(3), artifacts, { ...ctx, blueprint })
    expect(m.status).toBe("deployed")
    const rel = readRelease(write(m), m.manifestDigest, blueprint)
    expect(releaseOf(rel)).toBe(2)
    expect(rel.drawPolicy).toBe(v2.draftManifest.drawPolicy)
  })
  it("never writes a V2 record without the independent rebuild, at depth 2, or from an altered draft", () => {
    expect(() => finalManifest(v2.draftManifest, confirmed(3), artifacts, ctx)).toThrow(/independent rebuild/)
    expect(() => finalManifest(v2.draftManifest, confirmed(2), artifacts, { ...ctx, blueprint })).toThrow(/S3-draw-carrier is included/)
    const s2 = artifacts["S2-factory-bootstrap"], ref = Object.keys(s2.expect)[0]
    const alter = (patch: (x: any) => void) => { const x = structuredClone(v2.draftManifest); patch(x); return x }
    expect(() => rederive(alter(x => { x.drawPolicy = "ab".repeat(28) }), s2.expect[ref], blueprint)).toThrow(/re-derive/)
    expect(() => rederive(alter(x => { x.release.blueprintTitles = { draw: "seal_draw.seal_draw", factory: "seal_draw_factory.seal_draw_factory" } }), s2.expect[ref], blueprint)).toThrow(/re-derive/)
    expect(() => finalManifest(alter(x => { x.v1.preset.capacity = 8 }), confirmed(3), artifacts, { ...ctx, blueprint })).toThrow(/digest does not match/)
    expect(() => rederive(v2.draftManifest, { ...s2.expect[ref], datumHex: "d87980" }, blueprint)).toThrow(/FactoryV2/)
    expect(() => rederive(alter(x => { x.manifestDigest = "00".repeat(32) }), s2.expect[ref], blueprint)).toThrow(/pin/)
  })
})
