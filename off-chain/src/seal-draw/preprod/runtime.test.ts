import { describe, expect, it } from "vitest"
import { workerFunding, workerSeedLovelace, budgets, verifyTip, readRelease } from "./runtime.mjs"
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
  it("binds worker amounts, depth and distinct references independently of operator indices", async () => {
    const txHash = "fa".repeat(32)
    const key = (k: string, st?: string) => toBech32({ key: k.repeat(28), stake: st ? st.repeat(28) : null })
    const WORKER = key("33", "44"), BOOT = key("11", "22"), CARRIER = key("55", "66")
    const env = { SD_WORKER_SEED_REF: txHash + "#7", SD_WORKER_COLLATERAL_REF: txHash + "#1" }
    const output = (output_index: number, quantity: string) => ({
      output_index,
      amount: [{ unit: "lovelace", quantity }],
      address: WORKER,
      consumed_by_tx: null as string | null,
    })
    const outputs = [output(1, "5000000"), output(7, "75000000")]
    const runtime = {
      tip: { height: 104 },
      manifest: { parameters: { bootstrapRef: { txHash, outputIndex: 3 } }, bootstrapAddress: BOOT, drawReferenceAddress: CARRIER },
      provider: {
        get: async (path: string) =>
          path.endsWith("utxos") ? { outputs } : { valid_contract: true, block_height: 102 },
      },
    }
    await expect(workerFunding(runtime, env)).resolves.toMatchObject({
      reserved: txHash + "#1",
      seed: txHash + "#7",
    })
    await expect(workerFunding(runtime, {})).rejects.toThrow(/references/)
    await expect(workerFunding(runtime, { ...env, SD_WORKER_SEED_REF: txHash + "#3" })).rejects.toThrow(
      /bootstrap/,
    )
    await expect(workerFunding(runtime, { ...env, SD_WORKER_SEED_REF: txHash + "#2" })).rejects.toThrow(
      /output/,
    )
    await expect(workerFunding({ ...runtime, tip: { height: 103 } }, env)).rejects.toThrow(/depth/)
    outputs[1].consumed_by_tx = "42".repeat(32)
    await expect(workerFunding(runtime, env)).rejects.toThrow(/changed/)
    await expect(workerFunding(runtime, env, [{ hash: "42".repeat(32) }])).resolves.toMatchObject({
      seed: txHash + "#7",
    })
    outputs[0].consumed_by_tx = "51".repeat(32)
    await expect(workerFunding(runtime, env, [{ hash: "42".repeat(32) }])).rejects.toThrow(/changed/)
  })
  it("a larger operating seed is accepted only when approved, and then only at exactly that amount", async () => {
    const txHash = "fd".repeat(32)
    const key = (k: string, st?: string) => toBech32({ key: k.repeat(28), stake: st ? st.repeat(28) : null })
    const WORKER = key("33", "44")
    const SEED = "1994824819"
    // worker-all S0: #0 collateral, #1 operating seed.
    const env = { SD_WORKER_SEED_REF: txHash + "#1", SD_WORKER_COLLATERAL_REF: txHash + "#0", SD_WORKER_ADDRESS: WORKER }
    const runtime = {
      tip: { height: 104 },
      manifest: { parameters: { bootstrapRef: { txHash: "fc".repeat(32), outputIndex: 0 } }, bootstrapAddress: key("11", "22"), drawReferenceAddress: key("55", "66") },
      provider: { get: async (path: string) => path.endsWith("utxos")
        ? { outputs: [{ output_index: 0, address: WORKER, amount: [{ unit: "lovelace", quantity: "5000000" }], consumed_by_tx: null }, { output_index: 1, address: WORKER, amount: [{ unit: "lovelace", quantity: SEED }], consumed_by_tx: null }] }
        : { valid_contract: true, block_height: 102 } },
    }
    // Default (old path): only an exact 75 tADA seed.
    await expect(workerFunding(runtime, env)).rejects.toThrow(/wrong worker funding output/)
    await expect(workerFunding(runtime, { ...env, SD_WORKER_SEED_LOVELACE: SEED })).resolves.toMatchObject({ seed: txHash + "#1", reserved: txHash + "#0", seedLovelace: SEED })
    await expect(workerFunding(runtime, { ...env, SD_WORKER_SEED_LOVELACE: "1994824818" })).rejects.toThrow(/wrong worker funding output/)
    for (const bad of ["74999999", "45000000000000001", "100000000000000000", "1e9", "-1", "0x10", "075000000", " 2000000000"])
      await expect(workerFunding(runtime, { ...env, SD_WORKER_SEED_LOVELACE: bad })).rejects.toThrow(/worker seed amount/)
    expect(workerSeedLovelace({})).toBe("75000000")
    // No 2000 tADA ceiling: today's transfer is 2000 tADA, but a larger exact seed is accepted.
    for (const ok of ["2000000000", "2000000001", "2495000000", "45000000000000000"])
      expect(workerSeedLovelace({ SD_WORKER_SEED_LOVELACE: ok })).toBe(ok)
  })
  it("a seed above 2000 tADA is tracked exactly once confirmed, and only at the approved amount", async () => {
    const txHash = "fe".repeat(32)
    const key = (k: string, st?: string) => toBech32({ key: k.repeat(28), stake: st ? st.repeat(28) : null })
    const WORKER = key("33", "44")
    const SEED = "2494824819" // a 2500 tADA worker-all transfer less 5 tADA collateral and the fee
    const env = { SD_WORKER_SEED_REF: txHash + "#1", SD_WORKER_COLLATERAL_REF: txHash + "#0", SD_WORKER_ADDRESS: WORKER, SD_WORKER_SEED_LOVELACE: SEED }
    const at = (height: number) => ({
      tip: { height: 104 },
      manifest: { parameters: { bootstrapRef: { txHash: "fc".repeat(32), outputIndex: 0 } }, bootstrapAddress: key("11", "22"), drawReferenceAddress: key("55", "66") },
      provider: { get: async (path: string) => path.endsWith("utxos")
        ? { outputs: [{ output_index: 0, address: WORKER, amount: [{ unit: "lovelace", quantity: "5000000" }], consumed_by_tx: null }, { output_index: 1, address: WORKER, amount: [{ unit: "lovelace", quantity: SEED }], consumed_by_tx: null }] }
        : { valid_contract: true, block_height: height } },
    })
    await expect(workerFunding(at(102), env)).resolves.toMatchObject({ seed: txHash + "#1", reserved: txHash + "#0", seedLovelace: SEED })
    // Not yet confirmed to depth 3: refused, whatever the amount.
    await expect(workerFunding(at(103), env)).rejects.toThrow(/worker funding depth/)
    // A different amount at the seed ref is never the seed.
    await expect(workerFunding(at(102), { ...env, SD_WORKER_SEED_LOVELACE: "2494824818" })).rejects.toThrow(/wrong worker funding output/)
  })
  it("hard-fails worker funding held by the bootstrap or carrier key, whatever the stake part", async () => {
    const txHash = "fb".repeat(32)
    const key = (k: string, st?: string) => toBech32({ key: k.repeat(28), stake: st ? st.repeat(28) : null })
    const BOOT = key("11", "22"), CARRIER = key("55", "66")
    const env = { SD_WORKER_SEED_REF: txHash + "#0", SD_WORKER_COLLATERAL_REF: txHash + "#1" }
    const at = (address: string) => ({
      tip: { height: 104 },
      manifest: { parameters: { bootstrapRef: { txHash: "fc".repeat(32), outputIndex: 0 } }, bootstrapAddress: BOOT, drawReferenceAddress: CARRIER },
      provider: {
        get: async (path: string) =>
          path.endsWith("utxos")
            ? { outputs: [0, 1].map((i) => ({ output_index: i, address, amount: [{ unit: "lovelace", quantity: i ? "5000000" : "75000000" }], consumed_by_tx: null })) }
            : { valid_contract: true, block_height: 102 },
      },
    })
    for (const address of [BOOT, key("11"), key("11", "77"), CARRIER, key("55")])
      await expect(workerFunding(at(address), env)).rejects.toThrow(/differ from the bootstrap and carrier/)
    await expect(workerFunding(at(key("33", "44")), env)).resolves.toMatchObject({ address: key("33", "44") })
  })
  it("no template can enable a signer", () => {
    expect(() => readRelease("deployments/seal-draw-preprod.template.json", "a".repeat(64), {})).toThrow(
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
