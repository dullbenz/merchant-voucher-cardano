// Offline: real MeshJS TxBuilder, real compiled blueprint scripts, an
// in-memory provider and a fake evaluator. No network, devnet or Preprod.
import { describe, expect, it, beforeEach } from "vitest"
import { ApiError } from "../service/errors.ts"
import { isPinnedPreprod } from "../service/identity.ts"
import * as A from "../chain/abi.mjs"
import * as P from "../chain/plans.mjs"
import { toBech32 } from "../chain/decode.mjs"
import { createChainReader, deadlineSlot, phaseOf } from "./chain-reader.mjs"
import { createTxBuilder } from "./tx-builder.mjs"
import { addressHex, classify, refStr, valueDigest } from "./common.mjs"
import { readFileSync } from "node:fs"
import { blake2b } from "@meshsdk/core-cst"
import { serializeData } from "@meshsdk/core"
import { hasBlueprint, scripts, manifest, world, ref, T0, meshBuilder, fakeEvaluate, tracking } from "./world.test-helper.mjs"

const OFFSET = 1_655_683_200n
const slotOf = (ms: bigint) => (ms / 1000n - OFFSET).toString()
const creator = { key: "c1".repeat(28), stake: "c2".repeat(28) }
const buyer = { key: "b1".repeat(28), stake: null }

describe.runIf(hasBlueprint)("steel draw adapters (offline)", () => {
  const s = scripts()
  const m = manifest(s)
  let w: any, reader: any, builder: any, ctx: any
  const clock = { nowMs: () => Number(T0) }

  beforeEach(() => {
    w = world(s)
    reader = createChainReader({ provider: w.provider, manifest: m, clock })
    builder = createTxBuilder({ reader, meshBuilder: tracking(meshBuilder()), evaluate: fakeEvaluate(), ApiError })
    ctx = reader.ctx
    w.put(ref(7), toBech32({ script: s.factoryHash }), 2_000_000n, { [s.factoryHash + A.FACTORY_TOKEN_HEX]: 1n }, A.factoryState({ drawPolicy: s.drawPolicy, preset: 1, remaining: 8, admissionsEnd: T0 + 604_800_000n }))
    w.put(ref(1), toBech32(creator), 40_000_000n)
    w.put(ref(1, 1), toBech32(creator), 9_000_000n)
    w.put(ref(19), toBech32(creator), 5_000_000n)
    w.put(ref(20), toBech32(buyer), 30_000_000n)
  })

  const window = (ms: bigint) => ({ lowerSlot: slotOf(ms), upperSlotExclusive: (BigInt(slotOf(ms)) + 180n).toString() })
  const wallet = (a: any, refs: string[]) => ({ changeHex: addressHex(toBech32(a)), receiveHex: addressHex(toBech32(a)), utxoRefs: refs, collateralRefs: [refStr(ref(19))] })
  const req = (action: string, params: any, extra: any = {}) => ({ action, params, deploymentId: m.id, manifestDigest: m.manifestDigest, expectedRefs: action==="create"?[refStr(ref(7)),refStr(ref(8))]:[], feeCapLovelace: "2000000", window: window(T0), wallet: wallet(creator, [refStr(ref(1)), refStr(ref(1, 1))]), ...extra })

  function opened() {
    const seed = { ref: ref(1), address: creator, lovelace: 40_000_000n, assets: {} }
    const factory = { ref: ref(7), address: { script: ctx.factory }, lovelace: 2_000_000n, assets: { [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n }, datum: { drawPolicy: ctx.policy, preset: 1n, remaining: 8n, admissionsEnd: T0 + 604_800_000n } }
    const plan = P.create(ctx, { creator, seed, factory, settings: { ref: ref(8) }, nowMs: T0 })
    w.apply(plan)
    return plan
  }

  describe("datum decoding", () => {
    it("corrects MeshJS's off-by-one on negative bignums and checks the bytes", () => {
      const t = A.presetTerms(A.drawIdOf(ref(1)), creator, T0)
      const v = { terms: t, root: "cc".repeat(32), total: 3, y: [3n, -(2n ** 70n) - 5n], proof: [2n, 1n], disc: -(2n ** 1023n) - 7n, ell: 11n, phase: { kind: "disc", counter: 0, rounds: 0 }, anchor: ref(9), starter: creator }
      const name = A.verifyName(s.drawPolicy, t.drawId, ref(9))
      const u = { input: ref(40), output: { address: toBech32({ script: s.drawPolicy }), amount: [{ unit: "lovelace", quantity: "12000000" }, { unit: s.drawPolicy + name, quantity: "1" }], plutusData: serializeData(A.verifyData(v)) } }
      const c = classify(u, { policy: s.drawPolicy, factory: s.factoryHash })
      expect(c.kind).toBe("verify")
      expect(c.datum.disc).toBe(v.disc)
      expect(c.datum.y).toEqual(v.y)
      // Bytes that do not re-encode exactly give no role: the phase DiscCheck(0, 0)
      // rewritten with a non-minimal integer (0x1800) decodes to the same value.
      const minimal = serializeData(A.phase({ kind: "disc", counter: 0, rounds: 0 }))
      expect(u.output.plutusData.split(minimal)).toHaveLength(2)
      const odd = u.output.plutusData.replace(minimal, minimal.replace("9f0000ff", "9f180000ff"))
      expect(odd).not.toBe(u.output.plutusData)
      expect(classify({ ...u, output: { ...u.output, plutusData: odd } }, { policy: s.drawPolicy, factory: s.factoryHash }).kind).toBeNull()
    })
  })

  describe("chain reader", () => {
    it("refuses to start for any manifest that is not Preprod", () => {
      expect(() => createChainReader({ provider: w.provider, manifest: { ...m, network: "preview", magic: 2 } })).toThrow(/Preprod-only/)
      expect(() => createChainReader({ provider: w.provider, manifest: { ...m, magic: 764824073 } })).toThrow(/Preprod-only/)
    })

    it("reports the pinned Preprod identity", async () => {
      const id = await reader.identity()
      expect(isPinnedPreprod(id)).toBe(true)
    })

    it("hides provider messages (no URL or key reaches an error)", async () => {
      const bad = createChainReader({ provider: { ...w.provider, get: async () => { throw Error("https://p.example/key=abc down") } }, manifest: m, clock })
      await expect(bad.identity()).rejects.toThrow(/^provider unavailable$/)
      expect(await bad.txStatus("00".repeat(32), {})).toEqual({ kind: "unavailable", reason: "provider unavailable" })
    })

    it("reads the factory as the deployment", async () => {
      const d = await reader.deployment()
      expect(d).toMatchObject({ id: m.id, remainingCreates: 8, factoryRef: refStr(ref(7)), presetIds: ["1"] })
      expect(d.admissionsEnd).toBe(deadlineSlot(T0 + 604_800_000n))
    })

    it("resolves refs: unspent with value digest, spent or unknown as null", async () => {
      const plan = opened()
      void plan
      const r = await reader.resolveRefs([refStr(ref(1, 1)), refStr(ref(1)), refStr(ref(99))])
      expect(r.get(refStr(ref(1, 1)))).toMatchObject({ lovelace: "9000000", adaOnly: true, addressHex: addressHex(toBech32(creator)), valueDigest: valueDigest([{ unit: "lovelace", quantity: "9000000" }]) })
      expect(r.get(refStr(ref(1)))).toBeNull()
      expect(r.get(refStr(ref(99)))).toBeNull()
    })

    it("derives draw facts, view and list", async () => {
      const plan = opened()
      const d = await reader.getDraw(m.id, plan.drawId)
      expect(d.facts).toMatchObject({ closeSlot: slotOf(plan.terms.close), sealEnd: slotOf(plan.terms.sealEnd), refundAt: slotOf(plan.terms.refundAt), soldOut: false, merged: false, settled: false, outstandingReceipts: 0 })
      expect(d.view).toMatchObject({ phase: "sale", issued: 0, prizeLovelace: "3000000" })
      expect(await reader.getDraw("other-release", plan.drawId)).toBeNull()
      const list = await reader.listDraws({ deploymentId: m.id, limit: 10 })
      expect(list.items.map((x: any) => x.id)).toEqual([plan.drawId])
      expect((await reader.listDraws({ deploymentId: m.id, phase: "refund", limit: 10 })).items).toEqual([])
    })

    it("finds positions: orders and receipts of a wallet, and the creator's draws", async () => {
      const plan = opened()
      const st = await reader.drawState(plan.drawId)
      const o = w.apply(P.placeOrder(ctx, { drawId: plan.drawId, owner: buyer, holder: buyer }))
      const order = (await reader.drawState(plan.drawId)).orders[0]
      expect(order.ref.txHash).toBe(o.txHash)
      w.apply(P.fill(ctx, { node: st.node, order, nowMs: T0 + 60_000n }))
      const pos = await reader.positions({ deploymentId: m.id, addressesHex: [addressHex(toBech32(buyer))] })
      expect(pos.receipts).toHaveLength(1)
      expect(pos.receipts[0]).toMatchObject({ drawId: plan.drawId, index: 0 }) // UI displays Ticket #1
      const mine = await reader.positions({ deploymentId: m.id, addressesHex: [addressHex(toBech32(creator))] })
      expect(mine.creatorDraws.map((x: any) => x.drawId)).toEqual([plan.drawId])
    })

    it("reports tx status with depth, and not_seen for an unknown hash", async () => {
      w.txs.set("ab".repeat(32), { block: "bb".repeat(32), block_height: 3_999_998, slot: 199_999_000, valid_contract: true })
      expect(await reader.txStatus("ab".repeat(32), {})).toMatchObject({ kind: "included", depth: 3, validContract: true })
      expect(await reader.txStatus("cd".repeat(32), {})).toMatchObject({ kind: "not_seen", secondSource: null })
    })
  })

  describe("transaction builder", () => {
    it("builds a creator-signed create with real MeshJS and the compiled scripts", async () => {
      const b = await builder.build(req("create", { presetId: "1", creatorSeedRef: refStr(ref(1)) }, { expectedRefs: [refStr(ref(7)),refStr(ref(8))] }))
      expect(b.requiredSigners).toContain(creator.key)
      expect(b.inputs).toEqual(expect.arrayContaining([refStr(ref(1)), refStr(ref(7))]))
      expect(b.bodyHash).toMatch(/^[0-9a-f]{64}$/)
      expect(BigInt(b.feeLovelace)).toBeLessThanOrEqual(2_000_000n)
      expect(b.unsignedTxCbor.length / 2).toBeLessThan(16_384)
      // The planned outputs keep their indexes ahead of change.
      expect(b.outputs[0].assets[ctx.policy + b.expectedEffects.drawId]).toBe("1")
      expect(b.outputs[2].addressHex).toBe("70"+s.factoryHash)
      expect(b.walletNet).toBe(String(-14000000n-BigInt(b.feeLovelace)))
    })

    it("requires a matching canonical inclusion block, validity window and historical outputs", async () => {
      const b = await builder.build(req("create", { presetId: "1", creatorSeedRef: refStr(ref(1)) }))
      const hash = b.bodyHash
      const slot = Number(slotOf(T0))
      const block = "bb".repeat(32)
      const tx: any = { block, block_height: 3_999_998, slot, valid_contract: true }
      w.txs.set(hash, tx)
      const status = () => reader.txStatus(hash, { unsignedTxCbor: b.unsignedTxCbor })
      const get = w.provider.get.bind(w.provider)
      w.provider.get = async (path: string) => path === "blocks/3999998" ? { hash: block, slot: tx.slot } : get(path)
      expect(await status()).toMatchObject({ kind: "included", effects: "pending" })
      tx.block = "cc".repeat(32)
      expect(await status()).toMatchObject({ kind: "unavailable" })
      tx.block = block
      delete tx.valid_contract
      expect(await status()).toMatchObject({ kind: "unavailable" })
      tx.valid_contract = true
      const { Transaction, TransactionUnspentOutput, TransactionInput, fromTxUnspentOutput } = await import("@meshsdk/core-cst")
      const body = Transaction.fromCbor(b.unsignedTxCbor)
      for (const [index, out] of body.body().outputs().entries()) {
        const u = fromTxUnspentOutput(new TransactionUnspentOutput(new TransactionInput(hash, BigInt(index)), out))
        w.utxos.set(hash + "#" + index, u)
      }
      w.spent.add(hash + "#0")
      expect(await status()).toMatchObject({ kind: "included", depth: 3, effects: "verified" })
      tx.slot = Number(window(T0).upperSlotExclusive)
      expect(await status()).toMatchObject({ effects: "mismatch" })
      tx.slot = slot
      w.utxos.get(hash + "#0").output.address = toBech32(buyer)
      expect(await status()).toMatchObject({ effects: "mismatch" })
    })

    it("refuses a seed that is not one of the wallet's verified inputs", async () => {
      await expect(builder.build(req("create", { presetId: "1", creatorSeedRef: refStr(ref(20)) }))).rejects.toMatchObject({ code: "wrong_account" })
    })

    it("refuses a changed release and a spent expected ref", async () => {
      await expect(builder.build(req("create", { presetId: "1", creatorSeedRef: refStr(ref(1)) }, { manifestDigest: "00".repeat(32) }))).rejects.toMatchObject({ code: "release_digest_changed" })
      const plan = opened()
      await expect(builder.build(req("contribute", { drawId: plan.drawId, nonceHex32: "11".repeat(32) }, { expectedRefs: [refStr(ref(1))], window: window(plan.terms.close) }))).rejects.toMatchObject({ code: "contention" })
    })

    it("maps plan refusals to wrong_phase", async () => {
      const plan = opened()
      const st = await reader.drawState(plan.drawId)
      await expect(builder.build(req("contribute", { drawId: plan.drawId, nonceHex32: "11".repeat(32) }, { expectedRefs: [refStr(st.node.ref)] }))).rejects.toMatchObject({ code: "wrong_phase" })
    })

    it("builds an optional contribution in the window, and enforces the fee cap", async () => {
      const plan = opened()
      const st = await reader.drawState(plan.drawId)
      const r = req("contribute", { drawId: plan.drawId, nonceHex32: "11".repeat(32) }, { expectedRefs: [refStr(st.node.ref)], window: window(plan.terms.close) })
      const b = await builder.build(r)
      expect(b.inputs).toContain(refStr(st.node.ref))
      await expect(builder.build({ ...r, feeCapLovelace: "1000" })).rejects.toMatchObject({ code: "fee_cap_exceeded" })
    })

    it("enforces the whole declared budget across all redeemers before returning a quote", async () => {
      const request = req("create", { presetId: "1", creatorSeedRef: refStr(ref(1)) })
      for (const budget of [
        { mem: 2_260_000, steps: 100_000_000 },
        { mem: 200_000, steps: 1_370_000_000 },
        { mem: -1, steps: 1 },
      ]) {
        const costly = createTxBuilder({ reader, meshBuilder: tracking(meshBuilder()), evaluate: fakeEvaluate(budget), ApiError })
        await expect(costly.build(request)).rejects.toMatchObject({ code: "evaluation_failed" })
      }
    })

    it("reports a validator rejection as evaluation_failed", async () => {
      const plan = opened()
      const st = await reader.drawState(plan.drawId)
      const rejecting = createTxBuilder({ reader, meshBuilder: tracking(meshBuilder()), evaluate: fakeEvaluate(undefined, true), ApiError })
      await expect(rejecting.build(req("contribute", { drawId: plan.drawId, nonceHex32: "11".repeat(32) }, { expectedRefs: [refStr(st.node.ref)], window: window(plan.terms.close) }))).rejects.toMatchObject({ code: "evaluation_failed" })
    })

    it("assemble never accepts a changed body or an undecodable witness set", async () => {
      const b = await builder.build(req("create", { presetId: "1", creatorSeedRef: refStr(ref(1)) }))
      expect(await builder.assemble({ bodyHash: "00".repeat(32), unsignedTxCbor: b.unsignedTxCbor, requiredSigners: b.requiredSigners, witnessSetCbor: "a0" })).toMatchObject({ ok: false })
      expect(await builder.assemble({ bodyHash: b.bodyHash, unsignedTxCbor: b.unsignedTxCbor, requiredSigners: b.requiredSigners, witnessSetCbor: "zz" })).toMatchObject({ ok: false })
      expect(await builder.assemble({ bodyHash: b.bodyHash, unsignedTxCbor: b.unsignedTxCbor, requiredSigners: b.requiredSigners, witnessSetCbor: "a0" })).toMatchObject({ ok: false, reason: expect.stringMatching(/missing|decode/) })
    })
  })

  describe("frozen v1 contract", () => {
    it("value digest: BLAKE2b-256 of compact JSON of [unit, quantity] pairs in plain string order", () => {
      const unit = "ab".repeat(28) + "0001"
      const json = JSON.stringify([[unit, "1"], ["lovelace", "8000000"]]) // hex units sort before "lovelace"
      expect(json).toBe(`[["${unit}","1"],["lovelace","8000000"]]`)
      expect(valueDigest([{ unit: "lovelace", quantity: "8000000" }, { unit, quantity: "1" }])).toBe(blake2b.hash(Buffer.from(json, "utf8").toString("hex"), 32))
      expect(valueDigest([{ unit: "lovelace", quantity: "5" }])).toBe(blake2b.hash(Buffer.from('[["lovelace","5"]]', "utf8").toString("hex"), 32))
    })

    it("phases: sale, seal, verifying, refund, closed, settled (pending sweep), claimable, claimed", () => {
      const t = { close: 100n, sealEnd: 200n, refundAt: 300n }
      const st = (status: any, nodeLive = true) => ({ pot: { datum: { terms: t, status, nodeLive } } })
      expect(phaseOf(st({ kind: "open" }), 99)).toBe("sale")
      expect(phaseOf(st({ kind: "open" }), 100)).toBe("seal")
      expect(phaseOf(st({ kind: "open" }), 200)).toBe("verifying")
      expect(phaseOf(st({ kind: "open" }), 300)).toBe("refund")
      expect(phaseOf(st({ kind: "open" }, false), 300)).toBe("closed")
      expect(phaseOf(st({ kind: "settled", winner: 0, total: 1 }), 250)).toBe("settled")
      expect(phaseOf(st({ kind: "settled", winner: 0, total: 1 }, false), 250)).toBe("claimable")
      expect(phaseOf(st({ kind: "claimed" }, false), 250)).toBe("claimed")
    })
  })
})

it("shares the browser's value digest and exact slot vectors",()=>{
 const vectors=JSON.parse(readFileSync(new URL('../../../../spec/vectors/steel-draw-api-v1.json',import.meta.url),'utf8'))
 for(const c of vectors.values){
   expect(valueDigest(c.amount)).toBe(c.digest)
   expect(valueDigest([...c.amount].reverse())).toBe(c.digest)
 }
 for(const t of vectors.times)expect(deadlineSlot(Date.parse(t.iso))).toBe(t.slot)
})
