// Deterministic, offline: the whole operator path from unsigned setup
// artifacts to the record the release runtime accepts. The chain readback is
// synthesized from the artifacts' own bytes through the real classifier; no
// provider, key or network is used.
import { describe, expect, it } from "vitest"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { serializeAddressObj, pubKeyAddress } from "@meshsdk/core"
import { estimate } from "./setup.mjs"
import { checkArtifact, classifyChain, parseBody, STEPS } from "./checks.mjs"
import { finalManifest } from "./verify.mjs"
import { checkOperatorRecord } from "../chain/manifest.mjs"
import { readRelease } from "./runtime.mjs"

const blueprintPath = resolve(__dirname, "../../../../blueprint/plutus.json")
const addr = (k: string, s?: string) => serializeAddressObj(s ? pubKeyAddress(k.repeat(28), s.repeat(28)) : pubKeyAddress(k.repeat(28)), 0)
const BOOT = addr("11", "22"), WORKER = addr("33", "44"), CARRIER = addr("55", "66")

// Chain view of a body that landed exactly as built.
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

describe.runIf(existsSync(blueprintPath))("setup artifacts to release record (offline)", async () => {
  const blueprint = existsSync(blueprintPath) ? JSON.parse(readFileSync(blueprintPath, "utf8")) : null
  const r = blueprint && await estimate({ addrs: { network: "preprod", magic: 1, bootstrap: BOOT, worker: WORKER }, carrierAddress: CARRIER, factorySeedLovelace: 95_000_000n, settingsSeedLovelace: 5_000_000n, blueprint })
  const artifacts: any = r && Object.fromEntries(r.steps.map((s: any) => [s.step, s]))
  const ctx = { bootstrapAddress: BOOT, carrierAddress: CARRIER }
  const confirmed = (depth = 3) => STEPS.map((s, i) => {
    const body = parseBody(artifacts[s].unsignedCborHex), h = 5_600_000 + 10 * i
    return { step: s, txHash: body.txHash, fee: body.fee, ...classifyChain(body, { ...landed(body, h), tip: { height: 5_600_020 + depth - 1, slot: 0 } }) }
  })
  const write = (m: object) => { const p = join(mkdtempSync(join(tmpdir(), "sd-rel-")), "m.json"); writeFileSync(p, JSON.stringify(m)); return p }

  it("every artifact passes its byte checks with the carrier address as the target", () => {
    for (const s of STEPS) expect(checkArtifact(artifacts[s], ctx).problems).toEqual([])
  })
  it("refuses S3 against any other carrier target, or none", () => {
    const s3 = artifacts["S3-draw-carrier"]
    expect(checkArtifact(s3, { ...ctx, carrierAddress: addr("55") }).problems.join(";")).toMatch(/carrier address/)
    expect(checkArtifact(s3, { bootstrapAddress: BOOT }).problems.join(";")).toMatch(/verification target/)
    expect(checkArtifact(s3, { bootstrapAddress: BOOT, carrierAddress: addr("11", "99") }).problems.join(";")).toMatch(/carrier address|bootstrap key/)
  })
  it("confirmed at depth 3: the final record is exact and the runtime accepts it", () => {
    const m = finalManifest(r.draftManifest, confirmed(3), artifacts, ctx)
    expect(m.confirmations.map((c: any) => [c.step, c.depthAtVerify])).toEqual([[STEPS[0], 23], [STEPS[1], 13], [STEPS[2], 3]])
    expect(m.confirmations.map((c: any) => c.txHash)).toEqual(STEPS.map(s => artifacts[s].txHash))
    expect(m.drawReferenceAddress).toBe(CARRIER)
    expect(m.bootstrapAddress).toBe(BOOT)
    expect(checkOperatorRecord(m)).toBe(m)
    const rel = readRelease(write(m), m.manifestDigest, blueprint)
    expect(rel.drawPolicy).toBe(r.draftManifest.drawPolicy)
  })
  it("depth 2 is not confirmed and yields no record", () => {
    const res = confirmed(2)
    expect(res.map(x => x.status)).toEqual(["confirmed", "confirmed", "included"])
    expect(() => finalManifest(r.draftManifest, res, artifacts, ctx)).toThrow(/S3-draw-carrier is included/)
  })
  it("refuses a final record for any other bootstrap or carrier target", () => {
    expect(() => finalManifest(r.draftManifest, confirmed(), artifacts, { ...ctx, carrierAddress: addr("55") })).toThrow(/verification target/)
    expect(() => finalManifest(r.draftManifest, confirmed(), artifacts, { ...ctx, bootstrapAddress: WORKER })).toThrow(/bootstrap address/)
    expect(() => finalManifest(r.draftManifest, confirmed(), artifacts, {} as any)).toThrow(/bootstrap address/)
  })
  it("the runtime refuses an inexact setup record", () => {
    const m = finalManifest(r.draftManifest, confirmed(), artifacts, ctx)
    const bad = (patch: (x: any) => void, why: RegExp) => {
      const x = structuredClone(m); patch(x)
      expect(() => readRelease(write(x), m.manifestDigest, blueprint)).toThrow(why)
    }
    bad(x => { x.confirmations[2].depthAtVerify = 2 }, /depth >= 3/)
    bad(x => { x.confirmations.reverse() }, /confirmation 0 must be S1/)
    bad(x => { x.confirmations.pop() }, /three setup confirmations/)
    bad(x => { x.confirmations[1].block = "zz" }, /block hashes/)
    bad(x => { x.confirmations[1].slot = x.confirmations[0].slot }, /precedes/)
    bad(x => { x.confirmations[2].txHash = x.confirmations[1].txHash }, /distinct|does not match/)
    bad(x => { x.drawReferenceAddress = addr("11", "77") }, /other than the bootstrap key/)
    bad(x => { delete x.bootstrapAddress }, /bootstrapAddress/)
    bad(x => { x.drawReferenceAddress = "addr_test1wqsjm4nmw8vcds8puqy6akurzuzqmzuneautdxvg0ql8ftsg4fhgd" }, /key address/)
    bad(x => { x.status = "planned-not-on-chain" }, /not deployed/)
  })
})
