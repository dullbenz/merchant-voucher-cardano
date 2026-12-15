// Deterministic, offline: the whole operator path from unsigned setup
// artifacts to the record the release runtime accepts, on both networks. The
// chain readback is synthesized from the artifacts' own bytes through the
// real classifier; no provider, key or network is used.
import { describe, expect, it } from "vitest"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { serializeAddressObj, pubKeyAddress } from "@meshsdk/core"
import { estimate } from "./setup.mjs"
import { checkArtifact, classifyChain, parseBody, STEPS } from "./checks.mjs"
import { finalManifest, rederive } from "./verify.mjs"
import { DEPENDS } from "./sign.mjs"
import { checkManifest, checkOperatorRecord } from "../chain/manifest.mjs"
import { readRelease } from "./runtime.mjs"

const blueprintPath = resolve(__dirname, "../../../../blueprint/plutus.json")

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

it("each step is signed only after the one before it", () => {
  expect(DEPENDS).toEqual({ [STEPS[1]]: STEPS[0], [STEPS[2]]: STEPS[1], [STEPS[3]]: STEPS[2], [STEPS[4]]: STEPS[3] })
})

for (const network of ["preprod", "mainnet"] as const) {
  describe.runIf(existsSync(blueprintPath))(`setup artifacts to release record on ${network} (offline)`, async () => {
    const id = network === "mainnet" ? 1 : 0
    const addr = (k: string, s?: string) => serializeAddressObj(s ? pubKeyAddress(k.repeat(28), s.repeat(28)) : pubKeyAddress(k.repeat(28)), id)
    const BOOT = addr("11", "22"), WORKER = addr("33", "44"), REF = addr("55", "66")
    const blueprint = existsSync(blueprintPath) ? JSON.parse(readFileSync(blueprintPath, "utf8")) : null
    const r = blueprint && await estimate({ network, addrs: { network, magic: id ? 764824073 : 1, bootstrap: BOOT, reference: REF, worker: WORKER }, seedLovelace: 120_000_000n, blueprint })
    const artifacts: any = r && Object.fromEntries(r.steps.map((s: any) => [s.step, s]))
    const ctx = { bootstrapAddress: BOOT, referenceAddress: REF, blueprint }
    const confirmed = (depth = 3) => STEPS.map((s, i) => {
      const body = parseBody(artifacts[s].unsignedCborHex), h = 5_600_000 + 10 * i
      return { step: s, txHash: body.txHash, fee: body.fee, ...classifyChain(body, { ...landed(body, h), tip: { height: 5_600_040 + depth - 1, slot: 0 } }) }
    })
    const write = (m: object) => { const p = join(mkdtempSync(join(tmpdir(), "sd-rel-")), "m.json"); writeFileSync(p, JSON.stringify(m)); return p }

    it("every artifact passes its byte checks with the reference address as the target", () => {
      for (const s of STEPS) expect(checkArtifact(artifacts[s], ctx).problems).toEqual([])
      const s5 = parseBody(artifacts[STEPS[4]].unsignedCborHex)
      expect(s5.certificates).toEqual([{ kind: "RegistrationCertificate", credential: { script: true, hash: r.draftManifest.verifierHash }, deposit: "2000000" }])
      for (const s of STEPS.slice(0, 4)) expect(parseBody(artifacts[s].unsignedCborHex).certificates).toEqual([])
    })
    it("refuses S3 and S4 against any other reference target, or none", () => {
      for (const s of [STEPS[2], STEPS[3]]) {
        expect(checkArtifact(artifacts[s], { ...ctx, referenceAddress: addr("55") }).problems.join(";")).toMatch(/reference address/)
        expect(checkArtifact(artifacts[s], { bootstrapAddress: BOOT }).problems.join(";")).toMatch(/verification target/)
        expect(checkArtifact(artifacts[s], { bootstrapAddress: BOOT, referenceAddress: addr("11", "99") }).problems.join(";")).toMatch(/reference address|bootstrap key/)
      }
    })
    it("refuses an artifact moved to another step", () => {
      expect(checkArtifact({ ...artifacts[STEPS[2]], step: STEPS[3] }, ctx).problems).toEqual([])
      expect(checkArtifact({ ...artifacts[STEPS[2]], step: STEPS[1] }, ctx).problems.join(";")).toMatch(/only S3 and S4 may carry a reference script/)
      expect(checkArtifact({ ...artifacts[STEPS[4]], step: STEPS[1] }, ctx).problems.join(";")).toMatch(/only S5 may carry a certificate/)
      expect(checkArtifact({ ...artifacts[STEPS[1]], step: STEPS[3] }, ctx).problems.join(";")).toMatch(/only S1 and S2 may mint/)
    })
    it("confirmed at depth 3: the final record is exact, re-derives from the blueprint, and the runtime accepts it", () => {
      const m = finalManifest(r.draftManifest, confirmed(3), artifacts, ctx)
      expect(m.confirmations.map((c: any) => [c.step, c.depthAtVerify])).toEqual(STEPS.map((s, i) => [s, 43 - 10 * i]))
      expect(m.confirmations.map((c: any) => c.txHash)).toEqual(STEPS.map(s => artifacts[s].txHash))
      expect([m.network, m.status, m.referenceAddress, m.bootstrapAddress]).toEqual([network, "deployed", REF, BOOT])
      expect(checkManifest(m).network).toBe(network)
      expect(checkOperatorRecord(m)).toBe(m)
      expect(rederive(m, artifacts, blueprint).verifier.reward).toBe(artifacts[STEPS[4]].registration.rewardAddress)
      const rel = readRelease(write(m), m.manifestDigest, blueprint)
      expect([rel.drawPolicy, rel.verifierHash]).toEqual([r.draftManifest.drawPolicy, r.draftManifest.verifierHash])
    })
    it("depth 2 is not confirmed and yields no record", () => {
      const res = confirmed(2)
      expect(res.map(x => x.status)).toEqual(["confirmed", "confirmed", "confirmed", "confirmed", "included"])
      expect(() => finalManifest(r.draftManifest, res, artifacts, ctx)).toThrow(/S5-verifier-registration is included/)
    })
    it("refuses a record for any other bootstrap or reference target, without the blueprint, or after a protocol output was spent", () => {
      expect(() => finalManifest(r.draftManifest, confirmed(), artifacts, { ...ctx, referenceAddress: addr("55") })).toThrow(/verification target/)
      expect(() => finalManifest(r.draftManifest, confirmed(), artifacts, { ...ctx, bootstrapAddress: WORKER })).toThrow(/bootstrap address/)
      expect(() => finalManifest(r.draftManifest, confirmed(), artifacts, {} as any)).toThrow(/bootstrap address/)
      expect(() => finalManifest(r.draftManifest, confirmed(), artifacts, { ...ctx, blueprint: undefined })).toThrow(/independent rebuild/)
      const res = confirmed(); const ix = r.draftManifest.drawReferenceRef.outputIndex
      res[2] = { ...res[2], spent: { ...res[2].spent, [ix]: "ee".repeat(32) } }
      expect(() => finalManifest(r.draftManifest, res, artifacts, ctx)).toThrow(/already spent/)
    })
    it("refuses a draft whose chain identity does not re-derive", () => {
      const bad = (patch: (x: any) => void, why: RegExp) => {
        const x = structuredClone(r.draftManifest); patch(x)
        expect(() => finalManifest(x, confirmed(), artifacts, ctx)).toThrow(why)
      }
      bad(x => { x.timing = { ...x.timing, iterations: "1000" } }, /draw policy does not re-derive/)
      bad(x => { x.verifierHash = "ab".repeat(28) }, /verifier does not re-derive/)
      bad(x => { x.parameters.bootstrapRef = { txHash: "cd".repeat(32), outputIndex: 0 } }, /bootstrap out-ref/)
      bad(x => { x.manifestDigest = "00".repeat(32) }, /does not pin/)
      bad(x => { x.network = network === "mainnet" ? "preprod" : "mainnet" }, /network|key address|re-derive/)
    })
    it("the runtime refuses an inexact setup record", () => {
      const m = finalManifest(r.draftManifest, confirmed(), artifacts, ctx)
      const bad = (patch: (x: any) => void, why: RegExp) => {
        const x = structuredClone(m); patch(x)
        expect(() => readRelease(write(x), m.manifestDigest, blueprint)).toThrow(why)
      }
      bad(x => { x.confirmations[4].depthAtVerify = 2 }, /depth >= 3/)
      bad(x => { x.confirmations.reverse() }, /confirmation 0 must be S1/)
      bad(x => { x.confirmations.pop() }, /5 setup confirmations/)
      bad(x => { x.confirmations[1].block = "zz" }, /block hashes/)
      bad(x => { x.confirmations[1].slot = x.confirmations[0].slot }, /precedes/)
      bad(x => { x.confirmations[2].txHash = x.confirmations[1].txHash }, /distinct|does not match/)
      bad(x => { x.referenceAddress = addr("11", "77") }, /other than the bootstrap key/)
      bad(x => { delete x.bootstrapAddress }, /bootstrapAddress/)
      bad(x => { x.status = "planned-not-on-chain" }, /not deployed/)
      bad(x => { x.magic = 2 }, /magic/)
    })
  })
}
