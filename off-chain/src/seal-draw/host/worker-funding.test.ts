// Worker funding, the final checks shared with the service, and the worker's
// signing authorization. Offline: no provider, key or network.
import { describe, expect, it } from "vitest"
import { workerAddress, budgets, verifyTip, readRelease, WORKER_COLLATERAL } from "./runtime.mjs"
import { authorizeFundedStep, authorizeCollateralSplit, buildCollateralSplit, follow, SPLIT_FEE_CAP } from "./worker-funds.mjs"
import { createWorker } from "../worker/worker.mjs"
import { decodeDatum, toBech32 as bech32 } from "../chain/decode.mjs"
import { createChainReader } from "../adapters/chain-reader.mjs"
import { serializeData } from "@meshsdk/core"
import * as A from "../chain/abi.mjs"
import * as P from "../chain/plans.mjs"
import {
  scripts,
  manifest,
  world,
  meshBuilder,
  tracking,
  fakeEvaluate,
  settingsDatum,
  ref,
  T0,
  hasBlueprint,
} from "../worker/world.test-helper.mjs"

const net = A.NETWORKS.preprod
const toBech32 = (a: any) => bech32(a, net)

describe("worker funding and authorization", () => {
  it("accepts any key address on the release's network but never the bootstrap or reference-script key", () => {
    const key = (k: string, st?: string) => toBech32({ key: k.repeat(28), stake: st ? st.repeat(28) : null })
    const BOOT = key("11", "22"), CARRIER = key("55", "66")
    const runtime = { net, manifest: { bootstrapAddress: BOOT, referenceAddress: CARRIER } }
    for (const ok of [key("33", "44"), key("33")]) expect(workerAddress(runtime, ok)).toBe(ok)
    for (const address of [BOOT, key("11"), key("11", "77"), CARRIER, key("55")])
      expect(() => workerAddress(runtime, address)).toThrow(/differ from the bootstrap and reference-script keys/)
    expect(() => workerAddress(runtime, undefined)).toThrow(/worker address/)
    expect(() => workerAddress(runtime, bech32({ key: "33".repeat(28), stake: null }, A.NETWORKS.mainnet))).toThrow()
    expect(() => workerAddress(runtime, toBech32({ script: "33".repeat(28) }))).toThrow()
  })
  it("splits a 5 ADA collateral off the largest fund with a plain key transaction, and nothing else", async () => {
    const address = toBech32({ key: "e1".repeat(28), stake: null })
    const u = (i: number, q: bigint) => ({ input: { txHash: "ab".repeat(32), outputIndex: i }, output: { address, amount: [{ unit: "lovelace", quantity: String(q) }] } })
    // The reused wallet: two large outputs and no collateral.
    const wallet = { address, funds: [u(0, 997_000_000n), u(1, 1_003_000_000n)], reserved: null }
    const window = { lowerSlot: "1000", upperSlotExclusive: "1180" }
    const built = await buildCollateralSplit({ meshBuilder: meshBuilder(), wallet, window })
    const fee = authorizeCollateralSplit({ built, wallet })
    expect(fee).toBeGreaterThan(0n)
    expect(fee).toBeLessThanOrEqual(SPLIT_FEE_CAP)
    const { Transaction } = await import("@meshsdk/core-cst")
    const body = Transaction.fromCbor(built.tx).body()
    expect(body.inputs().values().map((i: any) => Number(i.index()))).toEqual([1])
    expect(body.outputs()[0].amount().coin()).toBe(WORKER_COLLATERAL)
    expect(body.outputs()[1].amount().coin()).toBe(1_003_000_000n - WORKER_COLLATERAL - fee)
    // Never with a collateral present, from foreign funds, or from a too-small output.
    expect(() => authorizeCollateralSplit({ built, wallet: { ...wallet, reserved: u(2, WORKER_COLLATERAL) } })).toThrow(/collateral already/)
    expect(() => authorizeCollateralSplit({ built, wallet: { ...wallet, funds: [wallet.funds[0]] } })).toThrow(/unapproved/)
    expect(() => authorizeCollateralSplit({ built, wallet: { ...wallet, address: toBech32({ key: "e2".repeat(28), stake: null }) } })).toThrow(/collateral outputs/)
    await expect(buildCollateralSplit({ meshBuilder: meshBuilder(), wallet: { ...wallet, funds: [u(0, 7_999_999n)] }, window })).rejects.toThrow(/no output/)
    // A split that carries collateral (or any script part) is not a plain transaction.
    const { collateral, spend, output, validity } = await import("@meshsdk/core")
    const withCollateral = await meshBuilder().build([spend.pubKey({ utxo: wallet.funds[1] }),
      output({ address, value: { lovelace: WORKER_COLLATERAL } }), collateral({ utxo: u(2, 9_000_000n) }),
      validity({ invalidBefore: 1000n, invalidHereafter: 1100n })], { payer: { changeAddress: address, utxos: [] } })
    expect(() => authorizeCollateralSplit({ built: withCollateral, wallet })).toThrow(/not a plain/)
  })
  it("no template can enable a signer", () => {
    expect(() => readRelease("deployments/sealdraw.template.json", "a".repeat(64), {})).toThrow(
      /refused/,
    )
  })
  it("rejects missing, partial or duplicated evaluation entries", () => {
    const row = { tag: "SPEND", index: 0, budget: { mem: 200, steps: 1500 } }
    expect(budgets([row])).toEqual([{ tag: "spend", index: 0, mem: 200, steps: 1500 }])
    // The verifier runs as a withdrawal; Mesh may name it REWARD or withdraw.
    expect(budgets([row, { ...row, tag: "REWARD" }])[1].tag).toBe("reward")
    expect(budgets([{ ...row, tag: "withdraw" }])[0].tag).toBe("reward")
    for (const rows of [
      [],
      [row, row],
      [{ ...row, index: -1 }],
      [{ ...row, tag: "VOTE" }],
      [{ ...row, budget: { mem: 0, steps: 1 } }],
      [{ ...row, budget: { mem: 1 } }],
    ]) {
      expect(() => budgets(rows)).toThrow()
    }
  })
  it("requires a recent tip whose timestamp agrees with the slot", () => {
    const time = Math.floor(Date.now() / 1000)
    for (const [network, offset] of [["preprod", 1655683200], ["mainnet", 1591566291]] as const) {
      const slot = time - offset
      expect(() => verifyTip({ time, slot }, network)).not.toThrow()
      expect(() => verifyTip({ time: time + 1, slot }, network)).toThrow()
      for (const dt of [-400, 30]) expect(() => verifyTip({ time: time + dt, slot: slot + dt }, network)).toThrow()
    }
    // A preprod tip read as mainnet is off by the networks' offset difference.
    expect(() => verifyTip({ time, slot: time - 1655683200 }, "mainnet")).toThrow()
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
    "authorizes real Mesh fill, contribute, merge and begin builds only within scope",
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
        datum: { drawPolicy: ctx.policy, preset: 3n },
      }
      const settings = { ref: ref(8), datum: decodeDatum("settings", serializeData(settingsDatum())) }
      const create = P.create(ctx, { creator: user, seed, factory, settings, nowMs: T0, price: 10_000_000n, close: T0 + 3_600_000n })
      const drawId = create.drawId
      w.apply(create)
      w.apply(P.placeOrder(ctx, { terms: create.terms, owner: user, holder: user }))
      const called: string[] = []
      for (const [job, now] of [
        ["fill", T0 + 2000n],
        ["contribute", create.terms.close],
        ["merge", create.terms.sealEnd],
        ["begin", create.terms.sealEnd + 2000n],
      ] as const) {
        const slot = BigInt(now) / 1000n - 1655683200n
        const mode = job === "fill" || job === "contribute" ? job : "settle"
        const worker = createWorker({
          reader,
          meshBuilder: tracking(meshBuilder()),
          evaluate: fakeEvaluate(),
          wallet,
          prover: { ensure: () => ({ state: "ready", proof: fakeProof }), status: () => ({ state: "ready", proof: fakeProof }) },
          window: { lowerSlot: String(slot), upperSlotExclusive: String(slot + 180n) },
          execute: async (built: any, plan: any) => {
            const args = { plan, built, mode, drawId, wallet }
            expect(authorizeFundedStep(args)).toBe(BigInt(built.fee))
            for (const wrong of [
              { mode: "observe" },
              { mode: mode === "fill" ? "settle" : "fill" },
              { drawId: "0".repeat(48) },
              { wallet: { ...wallet, reserved: funds[0] } },
              { wallet: { ...wallet, funds: [] } },
              { wallet: { ...wallet, address: toBech32({ key: "e2".repeat(28), stake: null }) } },
            ]) {
              expect(() => authorizeFundedStep({ ...args, ...wrong })).toThrow()
            }
            called.push(plan.action)
            w.apply(plan)
            return built.txHash
          },
        })
        expect((await worker.runStep(drawId, now)).job).toBe(job)
      }
      expect(called).toEqual(["fill", "contribute", "merge", "begin"])
    },
    45000,
  )
})

// The worker signs Begin without checking the mathematics (the chain does); shape only.
const fakeProof = { y: ["1", "2"], y_ser: "ab".repeat(100), pi: ["3", "4"], d: "5", ell: "7", hints: { 1024: [], 264: [] }, chunks: [] }
