// Offline: the S0 splitter turns one owner transfer (any size) into exactly
// the funding setup and the worker accept. No provider, key or network.
import { describe, expect, it } from "vitest"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { serializeAddressObj, pubKeyAddress } from "@meshsdk/core"
import { ESTIMATE_BUDGETS, estimate, offlineBuilder } from "./setup.mjs"
import { buildRecovery, buildSplit, buildWorkerAll, checkRoles, minimumTransfer, pickTransfer, planSplit, planWorkerAll, reviewSplit, reviewWorkerAll, MAX_LOVELACE, S0_FEE_CAP } from "./splitter.mjs"
import { MAX_LOVELACE as RUNTIME_MAX_LOVELACE } from "./runtime.mjs"

const addr = (k: string, s: string) => serializeAddressObj(pubKeyAddress(k.repeat(28), s.repeat(28)), 0)
const BOOT = addr("11", "22"), WORKER = addr("33", "44"), CARRIER = addr("55", "66"), OWNER = addr("77", "88"), INTAKE = addr("99", "aa")
const addrs = { network: "preprod", magic: 1, bootstrap: BOOT, worker: WORKER, intake: INTAKE }
const T = "7a".repeat(32)
const tADA = (n: number) => BigInt(Math.round(n * 1e6))
const transfer = (lovelace: bigint, address = INTAKE) => ({ input: { txHash: T, outputIndex: 1 }, output: { address, amount: [{ unit: "lovelace", quantity: String(lovelace) }] } })
const newBuilder = () => offlineBuilder(ESTIMATE_BUDGETS.settings)
const split = (o: object = {}) => buildSplit({ transfer: transfer(tADA(500)), addrs, carrierAddress: CARRIER, authorizedLovelace: tADA(180), withWorker: true, newBuilder, ...o } as never)
const blueprintPath = resolve(__dirname, "../../../../blueprint/plutus.json")

describe("S0 splitter plan", () => {
  it("uses only the authorized principal, fee included, whatever was deposited", () => {
    const p = planSplit({ transferLovelace: tADA(500), authorizedLovelace: tADA(180), withWorker: true })
    expect(p.factorySeed).toBe(tADA(94.5))
    expect(p.principal + p.feeCap).toBe(tADA(180))
    expect(planSplit({ transferLovelace: tADA(500), authorizedLovelace: tADA(1000) }).factorySeed).toBe(tADA(95))
    expect(planSplit({ transferLovelace: tADA(101), authorizedLovelace: tADA(100) }).principal).toBe(tADA(99.5))
    expect(() => planSplit({ transferLovelace: tADA(500), authorizedLovelace: tADA(95) })).toThrow(/too small/)
    expect(() => planSplit({ transferLovelace: tADA(500), authorizedLovelace: tADA(170), withWorker: true })).toThrow(/too small/)
    // Less deposited than the plan needs: nothing is built.
    expect(() => planSplit({ transferLovelace: tADA(99), authorizedLovelace: tADA(180) })).toThrow(/below the minimum/)
  })
  it("smallest single transfers: worker 81.5, setup 101.5, both 181.5 tADA", () => {
    expect(minimumTransfer("worker")).toBe(tADA(81.5))
    expect(minimumTransfer("split")).toBe(tADA(101.5))
    expect(minimumTransfer("split", true)).toBe(tADA(181.5))
    // 81 tADA cannot hold 75 + 5, a fee and a surplus output above the ledger minimum.
    expect(() => planSplit({ transferLovelace: tADA(81), authorizedLovelace: tADA(81), mode: "worker" })).toThrow(/below the minimum 81500000/)
    expect(planSplit({ transferLovelace: tADA(81.5), authorizedLovelace: tADA(80.5), mode: "worker" }).principal).toBe(tADA(80))
    expect(() => planSplit({ transferLovelace: tADA(500), authorizedLovelace: tADA(80.4), mode: "worker" })).toThrow(/too small/)
    expect(() => planSplit({ transferLovelace: tADA(500), authorizedLovelace: tADA(500), mode: "setup" })).toThrow(/mode/)
  })
  it("roles are distinct keys; the recovery address is explicit and approved by repeating it", () => {
    const base = { intake: INTAKE, bootstrap: BOOT, worker: WORKER, carrier: CARRIER }
    expect(Object.keys(checkRoles({ ...base, recovery: OWNER, recoveryApproval: OWNER }))).toEqual(["intake", "carrier", "bootstrap", "worker", "recovery"])
    expect(() => checkRoles({ ...base, peers: [addr("33", "00")] })).toThrow(/worker and peer worker 1/)
    expect(() => checkRoles({ ...base, recovery: OWNER })).toThrow(/approved/)
    expect(() => checkRoles({ ...base, recovery: OWNER, recoveryApproval: addr("77", "99") })).toThrow(/approved/)
    expect(() => checkRoles({ ...base, recovery: addr("11", "99"), recoveryApproval: addr("11", "99") })).toThrow(/bootstrap and recovery/)
    expect(() => checkRoles({ ...base, intake: addr("55", "00") })).toThrow(/intake and carrier/)
    expect(() => checkRoles({ ...base, recovery: "addr1qx", recoveryApproval: "addr1qx" })).toThrow(/Preprod/)
  })
  it("the transfer is exactly one clean unspent output to the intake key", () => {
    const o = (i: number, address: string, q: number, extra: object = {}) => ({ output_index: i, address, collateral: false, consumed_by_tx: null, amount: [{ unit: "lovelace", quantity: String(q) }], ...extra })
    expect(pickTransfer({ outputs: [o(0, OWNER, 9e6), o(1, INTAKE, 500e6)] }, INTAKE)).toEqual({ outputIndex: 1, lovelace: tADA(500) })
    expect(() => pickTransfer({ outputs: [o(0, INTAKE, 9e6), o(1, INTAKE, 500e6)] }, INTAKE)).toThrow(/exactly one/)
    expect(() => pickTransfer({ outputs: [o(1, INTAKE, 500e6, { consumed_by_tx: T })] }, INTAKE)).toThrow(/spent/)
    expect(() => pickTransfer({ outputs: [o(1, INTAKE, 500e6, { inline_datum: "00" })] }, INTAKE)).toThrow(/ADA-only/)
  })
})

describe("S0 splitter transaction (unsigned, reviewed)", () => {
  it("500 deposited, 180 authorized: seeds, worker funding, fee in cap, surplus left untouched at the intake key", async () => {
    const r = await split()
    expect(r.inputs).toEqual([`${T}#1`])
    expect(r.outputs.map((o: { address: string; lovelace: string }) => [o.address, o.lovelace])).toEqual([
      [BOOT, "94500000"], [BOOT, "5000000"], [WORKER, "75000000"], [WORKER, "5000000"], [INTAKE, String(tADA(500) - tADA(179.5) - BigInt(r.fee))],
    ])
    expect(BigInt(r.fee)).toBeGreaterThan(0n)
    expect(BigInt(r.fee)).toBeLessThanOrEqual(S0_FEE_CAP)
    expect(BigInt(r.plan.spentOfAuthorization)).toBeLessThanOrEqual(tADA(180))
    expect(r.changeRef).toBe(`${r.txHash}#4`)
    expect(r.next.worker).toEqual({ SD_WORKER_SEED_REF: `${r.txHash}#2`, SD_WORKER_COLLATERAL_REF: `${r.txHash}#3`, SD_WORKER_ADDRESS: WORKER })
    expect(r.submitted).toBe(false)
  })
  it("with an approved recovery address the surplus goes there and nowhere else", async () => {
    const r = await split({ recoveryAddress: OWNER, recoveryApproval: OWNER })
    expect(r.outputs.at(-1).address).toBe(OWNER)
    expect(r.outputs).toHaveLength(5)
    expect(r.next.surplus).toBeNull()
  })
  it("the current 100 tADA approval without a worker: 94.5 + 5 to the bootstrap key", async () => {
    const r = await split({ transfer: transfer(tADA(102)), authorizedLovelace: tADA(100), withWorker: false })
    expect(r.outputs.slice(0, 2).map((o: { lovelace: string }) => o.lovelace)).toEqual(["94500000", "5000000"])
    expect(r.outputs).toHaveLength(3)
    expect(r.next.worker).toBeNull()
  })
  it.runIf(existsSync(blueprintPath))("setup accepts S0's seeds unchanged and keeps its 20 tADA reserve", async () => {
    const r = await split()
    const b = (await estimate({ addrs, carrierAddress: CARRIER, factorySeedLovelace: BigInt(r.outputs[0].lovelace), settingsSeedLovelace: BigInt(r.outputs[1].lovelace), fundingTx: r.txHash, blueprint: JSON.parse(readFileSync(blueprintPath, "utf8")), release: 2 })).budget
    expect(BigInt(b.changeLovelace.total)).toBeGreaterThan(20_000_000n)
  })
  it("refuses a transfer elsewhere, a non-ADA transfer, too little, or an unapproved recovery", async () => {
    await expect(split({ transfer: transfer(tADA(500), BOOT) })).rejects.toThrow(/intake key/)
    const t = transfer(tADA(500))
    t.output.amount.push({ unit: "ab".repeat(28), quantity: "1" })
    await expect(split({ transfer: t })).rejects.toThrow(/ADA-only/)
    await expect(split({ transfer: transfer(tADA(150)) })).rejects.toThrow(/below the minimum/)
    await expect(split({ recoveryAddress: OWNER })).rejects.toThrow(/approved/)
    await expect(split({ recoveryAddress: WORKER, recoveryApproval: WORKER })).rejects.toThrow(/different keys/)
  })
  it("the review reads the bytes: any other plan, change address or authorization fails", async () => {
    const r = await split()
    const plan = planSplit({ transferLovelace: tADA(500), authorizedLovelace: tADA(180), withWorker: true })
    const ctx = { plan, addrs: { ...addrs, carrier: CARRIER }, transferRef: `${T}#1`, changeAddress: INTAKE }
    expect(reviewSplit(r.unsignedCborHex, ctx).problems).toEqual([])
    expect(reviewSplit(r.unsignedCborHex, { ...ctx, changeAddress: OWNER }).problems.join()).toMatch(/plain surplus output/)
    expect(reviewSplit(r.unsignedCborHex, { ...ctx, plan: { ...plan, factorySeed: tADA(95) } }).problems.join()).toMatch(/factory seed/)
    expect(reviewSplit(r.unsignedCborHex, { ...ctx, plan: { ...plan, authorized: plan.principal } }).problems.join()).toMatch(/exceeds the authorization/)
    expect(reviewSplit(r.unsignedCborHex, { ...ctx, transferRef: `${T}#0` }).problems.join()).toMatch(/exactly the transfer/)
    expect(reviewSplit(r.unsignedCborHex, { ...ctx, plan: { ...plan, feeCap: 1n } }).problems.join()).toMatch(/fee/)
  })
})

describe("worker-only S0 (Settings, factory and carrier already deployed)", () => {
  const PILOT_WORKER = addr("cc", "dd")
  const workerOnly = (o: object = {}) => buildSplit({ transfer: transfer(tADA(82)), addrs: { network: "preprod", magic: 1, worker: WORKER, intake: INTAKE }, carrierAddress: CARRIER, authorizedLovelace: tADA(81), mode: "worker", peers: [PILOT_WORKER], newBuilder, ...o } as never)
  it("82 tADA: exactly 75 + 5 to the worker, fee in cap, plain surplus at the intake key; no bootstrap needed", async () => {
    const r = await workerOnly()
    expect(r.inputs).toEqual([`${T}#1`])
    expect(r.outputs.map((o: { address: string; lovelace: string }) => [o.address, o.lovelace])).toEqual([
      [WORKER, "75000000"], [WORKER, "5000000"], [INTAKE, String(tADA(2) - BigInt(r.fee))],
    ])
    expect(BigInt(r.fee)).toBeLessThanOrEqual(S0_FEE_CAP)
    expect(BigInt(r.plan.spentOfAuthorization)).toBeLessThanOrEqual(tADA(81))
    expect(r.next).toMatchObject({ setup: null, worker: { SD_WORKER_SEED_REF: `${r.txHash}#0`, SD_WORKER_COLLATERAL_REF: `${r.txHash}#1`, SD_WORKER_ADDRESS: WORKER } })
    expect(r.review).toMatchObject({ mode: "worker", transfer: { ref: `${T}#1`, address: INTAKE, lovelace: "82000000" }, changeAddress: INTAKE, peers: [PILOT_WORKER] })
  })
  it("the smallest accepted transfer, 81.5 tADA, still leaves a valid surplus output", async () => {
    const r = await workerOnly({ transfer: transfer(tADA(81.5)), authorizedLovelace: tADA(80.5) })
    expect(BigInt(r.outputs[2].lovelace)).toBeGreaterThanOrEqual(tADA(1) - S0_FEE_CAP)
  })
  it("owner recovery address takes the surplus; never the bootstrap, carrier or a peer worker", async () => {
    const r = await workerOnly({ recoveryAddress: OWNER, recoveryApproval: OWNER })
    expect(r.outputs.at(-1).address).toBe(OWNER)
    await expect(workerOnly({ peers: [addr("33", "ee")] })).rejects.toThrow(/peer worker/)
    await expect(workerOnly({ addrs: { network: "preprod", magic: 1, worker: WORKER, intake: INTAKE, bootstrap: addr("99", "00") } })).rejects.toThrow(/intake and bootstrap/)
    await expect(workerOnly({ recoveryAddress: CARRIER, recoveryApproval: CARRIER })).rejects.toThrow(/different keys/)
    await expect(workerOnly({ transfer: transfer(tADA(81)) })).rejects.toThrow(/below the minimum/)
  })
  it("the worker-mode review refuses a body built for another mode or with bootstrap outputs", async () => {
    const r = await workerOnly()
    const plan = planSplit({ transferLovelace: tADA(82), authorizedLovelace: tADA(81), mode: "worker" })
    const ctx = { plan, addrs: { intake: INTAKE, worker: WORKER, carrier: CARRIER, bootstrap: BOOT }, transferRef: `${T}#1`, changeAddress: INTAKE }
    expect(reviewSplit(r.unsignedCborHex, ctx).problems).toEqual([])
    expect(reviewSplit(r.unsignedCborHex, { ...ctx, addrs: { ...ctx.addrs, worker: OWNER } }).problems.join()).toMatch(/worker seed/)
    const s = await split()
    expect(reviewSplit(s.unsignedCborHex, { ...ctx, plan: { ...plan, transfer: tADA(500) } }).problems.join()).toMatch(/bootstrap key/)
  })
})

describe("worker-all S0 (opt-in: the whole exactly-authorized transfer to the worker)", () => {
  const PILOT_WORKER = addr("cc", "dd")
  const A = { network: "preprod", magic: 1, worker: WORKER, intake: INTAKE, bootstrap: BOOT }
  const all = (o: object = {}) => buildWorkerAll({ transfer: transfer(tADA(2000)), addrs: A, carrierAddress: CARRIER, authorizedLovelace: 2_000_000_000n, approveAllToWorker: WORKER, peers: [PILOT_WORKER], newBuilder, ...o } as never)
  it("2000 tADA: 5 tADA collateral and every other lovelace but the fee as worker operating seed", async () => {
    const r = await all()
    expect(r.inputs).toEqual([`${T}#1`])
    const fee = BigInt(r.fee)
    expect(fee > 0n && fee <= S0_FEE_CAP).toBe(true)
    expect(r.outputs.map((o: { address: string; lovelace: string }) => [o.address, o.lovelace])).toEqual([[WORKER, "5000000"], [WORKER, String(2_000_000_000n - 5_000_000n - fee)]])
    expect(r.next.worker).toEqual({ SD_WORKER_SEED_REF: `${r.txHash}#1`, SD_WORKER_COLLATERAL_REF: `${r.txHash}#0`, SD_WORKER_SEED_LOVELACE: String(2_000_000_000n - 5_000_000n - fee), SD_WORKER_ADDRESS: WORKER })
    expect(r.changeRef).toBeNull()
    expect(r.plan.surplus).toBe("0")
  })
  it("refuses anything above or below the exact authorization", async () => {
    expect(() => planWorkerAll({ transferLovelace: 2_000_000_001n, authorizedLovelace: 2_000_000_000n })).toThrow(/exceeds the exact authorization/)
    expect(() => planWorkerAll({ transferLovelace: tADA(1999), authorizedLovelace: 2_000_000_000n })).toThrow(/below the exact authorization/)
    expect(() => planWorkerAll({ transferLovelace: tADA(80), authorizedLovelace: tADA(80) })).toThrow(/minimum/)
    await expect(all({ transfer: transfer(tADA(2500)) })).rejects.toThrow(/exceeds the exact authorization/)
    // Only the ledger's total supply bounds an amount; that is not a funding policy.
    expect(MAX_LOVELACE).toBe(RUNTIME_MAX_LOVELACE)
    expect(() => planWorkerAll({ transferLovelace: MAX_LOVELACE + 1n, authorizedLovelace: MAX_LOVELACE + 1n })).toThrow(/total lovelace supply/)
  })
  it("has no 2000 tADA ceiling: a larger transfer works when it is exactly authorized", async () => {
    // 2000 tADA is today's transfer, not a cap.
    expect(planWorkerAll({ transferLovelace: 2_000_000_001n, authorizedLovelace: 2_000_000_001n }).authorized).toBe(2_000_000_001n)
    for (const n of [2001, 2500, 10_000]) {
      const r = await all({ authorizedLovelace: tADA(n), transfer: transfer(tADA(n)) })
      const fee = BigInt(r.fee)
      expect(fee > 0n && fee <= S0_FEE_CAP).toBe(true)
      expect(r.outputs.map((o: { address: string; lovelace: string }) => [o.address, o.lovelace])).toEqual([[WORKER, "5000000"], [WORKER, String(tADA(n) - 5_000_000n - fee)]])
      expect(r.next.worker.SD_WORKER_SEED_LOVELACE).toBe(String(tADA(n) - 5_000_000n - fee))
      const plan = planWorkerAll({ transferLovelace: tADA(n), authorizedLovelace: tADA(n) })
      expect(reviewWorkerAll(r.unsignedCborHex, { plan, addrs: { intake: INTAKE, worker: WORKER, carrier: CARRIER }, transferRef: `${T}#1` }).problems).toEqual([])
    }
    // The fee cap, collateral, worker approval and roles still hold at any size.
    await expect(all({ authorizedLovelace: tADA(2500), transfer: transfer(tADA(2500)), approveAllToWorker: OWNER })).rejects.toThrow(/approve-all-to-worker/)
    await expect(all({ authorizedLovelace: tADA(2500), transfer: transfer(tADA(2500), BOOT) })).rejects.toThrow(/intake key/)
  })
  it("is opt-in and has no other destination", async () => {
    await expect(all({ approveAllToWorker: undefined })).rejects.toThrow(/approve-all-to-worker/)
    await expect(all({ approveAllToWorker: OWNER })).rejects.toThrow(/approve-all-to-worker/)
    await expect(all({ recoveryAddress: OWNER })).rejects.toThrow(/no other destination/)
    await expect(all({ peers: [] })).rejects.toThrow(/peers/)
    await expect(all({ peers: [addr("33", "ee")] })).rejects.toThrow(/peer worker/)
    await expect(all({ addrs: { ...A, worker: addr("11", "99") }, approveAllToWorker: addr("11", "99") })).rejects.toThrow(/bootstrap and worker/)
    await expect(all({ transfer: transfer(tADA(2000), BOOT) })).rejects.toThrow(/intake key/)
  })
  it("the byte review refuses a body built for another mode or another split", async () => {
    const r = await all()
    const plan = planWorkerAll({ transferLovelace: 2_000_000_000n, authorizedLovelace: 2_000_000_000n })
    const ctx = { plan, addrs: { intake: INTAKE, worker: WORKER, carrier: CARRIER }, transferRef: `${T}#1` }
    expect(reviewWorkerAll(r.unsignedCborHex, ctx).problems).toEqual([])
    expect(reviewWorkerAll(r.unsignedCborHex, { ...ctx, addrs: { ...ctx.addrs, worker: OWNER } }).problems.join()).toMatch(/does not pay the worker/)
    expect(reviewWorkerAll(r.unsignedCborHex, { ...ctx, plan: { ...plan, transfer: tADA(1999) } }).problems.join()).toMatch(/whole remainder/)
    // The earlier default split (82 tADA, 75 + 5 + surplus) never passes this review.
    const old = await buildSplit({ transfer: transfer(tADA(2000)), addrs: A, carrierAddress: CARRIER, authorizedLovelace: tADA(81), mode: "worker", peers: [PILOT_WORKER], newBuilder } as never)
    expect(reviewWorkerAll(old.unsignedCborHex, ctx).problems.join()).toMatch(/exactly two outputs/)
  })
  it("the old worker mode is unchanged: exactly 75 + 5 plus surplus", async () => {
    const old = await buildSplit({ transfer: transfer(tADA(82)), addrs: A, carrierAddress: CARRIER, authorizedLovelace: tADA(81), mode: "worker", peers: [PILOT_WORKER], newBuilder } as never)
    expect(old.outputs.slice(0, 2).map((o: { lovelace: string }) => o.lovelace)).toEqual(["75000000", "5000000"])
    expect(old.mode).toBe("worker")
  })
})

describe("surplus recovery", () => {
  it("spends only the recorded plain surplus, all of it less the fee, to the approved address", async () => {
    const s0 = await split()
    const surplus = BigInt(s0.outputs[4].lovelace)
    const change = { input: { txHash: s0.txHash, outputIndex: 4 }, output: { address: INTAKE, amount: [{ unit: "lovelace", quantity: String(surplus) }] } }
    const r = await buildRecovery({ s0, change, addrs, carrierAddress: CARRIER, recoveryAddress: OWNER, recoveryApproval: OWNER, newBuilder })
    expect(r.inputs).toEqual([`${s0.txHash}#4`])
    expect(r.outputs).toEqual([{ index: 0, address: OWNER, lovelace: String(surplus - BigInt(r.fee)) }])
    // Never a seed, never another amount, never without approval, never to a SealDraw key.
    const seed = { input: { txHash: s0.txHash, outputIndex: 0 }, output: { address: BOOT, amount: [{ unit: "lovelace", quantity: "94500000" }] } }
    await expect(buildRecovery({ s0, change: seed, addrs, carrierAddress: CARRIER, recoveryAddress: OWNER, recoveryApproval: OWNER, newBuilder })).rejects.toThrow(/only the S0 surplus/)
    const other = { ...change, output: { ...change.output, amount: [{ unit: "lovelace", quantity: "1000000000" }] } }
    await expect(buildRecovery({ s0, change: other, addrs, carrierAddress: CARRIER, recoveryAddress: OWNER, recoveryApproval: OWNER, newBuilder })).rejects.toThrow(/differs from the S0 record/)
    await expect(buildRecovery({ s0, change, addrs, carrierAddress: CARRIER, recoveryAddress: OWNER, newBuilder })).rejects.toThrow(/approved/)
    await expect(buildRecovery({ s0, change, addrs, carrierAddress: CARRIER, recoveryAddress: CARRIER, recoveryApproval: CARRIER, newBuilder })).rejects.toThrow(/different keys/)
    const sent = await split({ recoveryAddress: OWNER, recoveryApproval: OWNER })
    await expect(buildRecovery({ s0: sent, change, addrs, carrierAddress: CARRIER, recoveryAddress: OWNER, recoveryApproval: OWNER, newBuilder })).rejects.toThrow(/no surplus/)
  })
})
