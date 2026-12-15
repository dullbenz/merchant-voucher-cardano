// Offline: setup from the owner's ONE transfer. S1 spends the transfer, S2
// spends S1's change, which is the bootstrap out-ref, so the factory hash is
// fixed by S1's unsigned body before anything is submitted. No provider,
// key or network.
import { describe, expect, it } from "vitest"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { serializeAddressObj, pubKeyAddress } from "@meshsdk/core"
import { estimate, fundingDepth } from "./setup.mjs"
import { checkArtifact, parseBody, STEPS } from "./checks.mjs"
import { applyFamily } from "../chain/apply.mjs"

const addr = (k: string, s?: string) => serializeAddressObj(s ? pubKeyAddress(k.repeat(28), s.repeat(28)) : pubKeyAddress(k.repeat(28)), 0)
const BOOT = addr("11", "22"), WORKER = addr("33", "44"), REF = addr("55", "66")
const T = "fa".repeat(32)

it("the transfer must be valid and at depth >= 3", () => {
  expect(fundingDepth({ block_height: 100, valid_contract: true }, 102)).toBe(3)
  expect(() => fundingDepth({ block_height: 100, valid_contract: true }, 101)).toThrow(/funding not confirmed \(depth 2/)
  expect(() => fundingDepth({ block_height: 100, valid_contract: false }, 110)).toThrow(/valid false/)
  expect(() => fundingDepth(null, 110)).toThrow(/not confirmed/)
})

const blueprintPath = resolve(__dirname, "../../../../blueprint/plutus.json")
describe.runIf(existsSync(blueprintPath))("setup from one transfer (offline estimate)", async () => {
  const blueprint = existsSync(blueprintPath) ? JSON.parse(readFileSync(blueprintPath, "utf8")) : null
  const addrs = { network: "preprod", magic: 1, bootstrap: BOOT, reference: REF, worker: WORKER }
  const args = { network: "preprod", addrs, seedLovelace: 120_000_000n, fundingTx: T, outputIndex: 2, blueprint }
  const r = blueprint && await estimate(args)
  const steps: any[] = r ? STEPS.map(s => r.steps.find((x: { step: string }) => x.step === s)) : []

  it("S1 spends only the transfer; S2 spends S1's change; each later step the change before it", () => {
    const [s1, s2, s3, s4, s5] = steps
    expect(s1.inputs).toEqual([T + "#2"])
    const changeIndex = (prev: any, next: any) => Number(next.dependsOn[0].match(/#(\d+)/)[1])
    for (const [prev, next] of [[s1, s2], [s2, s3], [s3, s4], [s4, s5]]) {
      const i = changeIndex(prev, next)
      expect(next.inputs).toEqual([prev.txHash + "#" + i])
      const o = prev.outputs[i]
      expect([o.address, Object.keys(o.value)]).toEqual([BOOT, ["lovelace"]])
    }
    for (const s of steps) expect(checkArtifact(s, { bootstrapAddress: BOOT, referenceAddress: REF }).problems).toEqual([])
  })
  it("the bootstrap out-ref is S1's change, named by S1's unsigned body hash, so the factory is known before submission", () => {
    const [s1, s2] = steps
    const boot = r.draftManifest.parameters.bootstrapRef
    expect(boot.txHash).toBe(s1.txHash)
    expect(boot.txHash).toBe(parseBody(s1.unsignedCborHex).txHash)
    expect(s2.inputs).toEqual([`${boot.txHash}#${boot.outputIndex}`])
    expect(r.draftManifest.bootstrapTx).toBe(s2.txHash)
    // The factory, and through it the draw policy, re-derive from S1's out-ref alone.
    const fam = applyFamily(blueprint, { bootstrapRef: boot, settingsPolicy: r.draftManifest.settings.policy, settingsName: r.draftManifest.settings.name, network: "preprod", timing: r.draftManifest.timing })
    expect([fam.factory.hash, fam.draw.policy]).toEqual([r.draftManifest.factoryHash, r.draftManifest.drawPolicy])
  })
  it("another transfer changes S1's body, hence the bootstrap out-ref, the factory and the draw policy", async () => {
    const other = await estimate({ ...args, seedLovelace: 121_000_000n })
    expect(other.steps[0].txHash).not.toBe(steps[0].txHash)
    expect(other.draftManifest.parameters.bootstrapRef.txHash).toBe(other.steps[0].txHash)
    expect(other.draftManifest.factoryHash).not.toBe(r.draftManifest.factoryHash)
    expect(other.draftManifest.drawPolicy).not.toBe(r.draftManifest.drawPolicy)
    // Only the amounts differ: same locked values and sizes.
    expect(other.budget.lockedLovelace).toEqual(r.budget.lockedLovelace)
    expect(other.budget.bytesWithOneWitness).toEqual(r.budget.bytesWithOneWitness)
  }, 240_000)
  it("collateral is the key input the step spends; nothing else is needed from the owner", () => {
    for (const s of [steps[0], steps[1], steps[4]]) {
      expect(s.collateral?.inputs).toEqual(s.inputs)
      expect(BigInt(s.collateral.total)).toBeGreaterThan(0n)
    }
    for (const s of [steps[2], steps[3]]) expect(s.collateral).toBeNull()
  })
})
