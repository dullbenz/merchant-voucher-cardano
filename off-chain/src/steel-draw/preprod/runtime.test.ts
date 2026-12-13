import { describe, expect, it } from "vitest"
import { budgets, verifyTip, readRelease } from "./runtime.mjs"
import { authorizeWorker, follow } from "./worker-canary.mjs"
import { createWorker } from "../worker/worker.mjs"
import { toBech32 } from "../chain/decode.mjs"
import { createChainReader } from "../adapters/chain-reader.mjs"
import * as A from "../chain/abi.mjs"
import * as P from "../chain/plans.mjs"
import {
  scripts,
  manifest,
  world,
  meshBuilder,
  tracking,
  fakeEvaluate,
  ref,
  T0,
  hasBlueprint,
} from "../adapters/world.test-helper.mjs"

describe("Preprod canary boundaries", () => {
  it("no template can enable a signer", () => {
    expect(() => readRelease("deployments/steel-draw-preprod.template.json", "a".repeat(64), {})).toThrow(
      /refused/,
    )
  })
  it("rejects missing, partial or duplicated evaluation entries", () => {
    const row = { tag: "SPEND", index: 0, budget: { mem: 200, steps: 1500 } }
    expect(budgets([row])).toEqual([{ tag: "spend", index: 0, mem: 200, steps: 1500 }])
    for (const rows of [
      [],
      [row, row],
      [{ ...row, index: -1 }],
      [{ ...row, tag: "CERT" }],
      [{ ...row, budget: { mem: 0, steps: 1 } }],
      [{ ...row, budget: { mem: 1 } }],
    ]) {
      expect(() => budgets(rows)).toThrow()
    }
  })
  it("requires a recent tip whose timestamp agrees with the slot", () => {
    const time = Math.floor(Date.now() / 1000),
      slot = time - 1655683200
    expect(() => verifyTip({ time, slot })).not.toThrow()
    expect(() => verifyTip({ time: time + 1, slot })).toThrow()
    for (const dt of [-400, 30]) expect(() => verifyTip({ time: time + dt, slot: slot + dt })).toThrow()
  })
  it("never releases an unresolved worker hash for a second build", () => {
    const ok = { kind: "included", validContract: true, depth: 3, effects: "verified" }
    expect(follow(ok)).toBe("confirmed")
    for (const pending of [
      { kind: "not_seen", secondSource: null },
      { kind: "unavailable" },
      { ...ok, depth: 2 },
      { ...ok, effects: "pending" },
    ])
      expect(follow(pending)).toBe("wait")
    for (const failure of [
      { ...ok, effects: "mismatch" },
      { ...ok, validContract: false },
    ])
      expect(follow(failure)).toBe("halt")
  })
  it.runIf(hasBlueprint)(
    "authorizes one real Mesh fill, merge and begin build only within scope and budget",
    async () => {
      const s = scripts(),
        w = world(s),
        reader = createChainReader({ provider: w.provider, manifest: manifest(s) }),
        ctx = reader.ctx
      const workerKey = { key: "e1".repeat(28), stake: null },
        address = toBech32(workerKey)
      const funds = [w.put(ref(30), address, 60000000n)],
        reserved = w.put(ref(31), address, 5000000n)
      const wallet = { address, utxos: async () => funds, funds, reserved }
      const user = { key: "c1".repeat(28), stake: null },
        seed = { ref: ref(1), address: user, lovelace: 40000000n, assets: {} }
      const factory = {
        ref: ref(7),
        address: { script: ctx.factory },
        lovelace: 2000000n,
        assets: { [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n },
        datum: { drawPolicy: ctx.policy, preset: 1n, remaining: 8n, admissionsEnd: T0 + 604800000n },
      }
      const create = P.create(ctx, { creator: user, seed, factory, settings: { ref: ref(8) }, nowMs: T0 })
      const drawId = create.drawId
      w.apply(create)
      w.apply(P.placeOrder(ctx, { drawId, owner: user, holder: user }))
      const called: string[] = []
      for (const [job, now] of [
        ["fill", T0 + 2000n],
        ["merge", create.terms.sealEnd],
        ["begin", create.terms.sealEnd + 2000n],
      ] as const) {
        const slot = BigInt(now) / 1000n - 1655683200n
        const worker = createWorker({
          reader,
          meshBuilder: tracking(meshBuilder()),
          evaluate: fakeEvaluate(),
          wallet,
          window: { lowerSlot: String(slot), upperSlotExclusive: String(slot + 180n) },
          execute: async (built: any, plan: any) => {
            const args = {
              plan,
              built,
              mode: job === "fill" ? "fill" : "settle",
              drawId,
              wallet,
              count: 0,
              feeTotal: 0n,
            }
            expect(authorizeWorker(args)).toBe(BigInt(built.fee))
            for (const wrong of [
              { mode: "observe" },
              { mode: job === "fill" ? "settle" : "fill" },
              { drawId: "0".repeat(48) },
              { count: 52 },
              { feeTotal: 48000000n },
              { wallet: { ...wallet, reserved: funds[0] } },
            ]) {
              expect(() => authorizeWorker({ ...args, ...wrong })).toThrow()
            }
            called.push(plan.action)
            w.apply(plan)
            return built.txHash
          },
        })
        expect((await worker.runStep(drawId, now)).job).toBe(job)
      }
      expect(called).toEqual(["fill", "merge", "begin"])
    },
    45000,
  )
})
