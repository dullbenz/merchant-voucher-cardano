// Worker service: scope, ledger, priorities and proving, on an in-memory chain. Offline.
import { describe, expect, it } from "vitest"
import { serializeData } from "@meshsdk/core"
import { resolveTxHash } from "@meshsdk/core-cst"
import * as A from "../chain/abi.mjs"
import * as P from "../chain/plans.mjs"
import { decodeDatum, toBech32 } from "../chain/decode.mjs"
import { createChainReader } from "../adapters/chain-reader.mjs"
import { workerMode, inspectLedger, choose, proverConcurrency, lockPaths, peerKeys, fundedFor, affordable } from "./worker-service.mjs"
import { WORKER_MIN_FUNDS } from "../worker/worker.mjs"
import { scripts, manifest, world, settingsDatum, ref, T0, hasBlueprint } from "../worker/world.test-helper.mjs"

const net = A.NETWORKS.preprod
const PIN = "ab".repeat(32)

describe("worker scope", () => {
  it("observe has no key; run needs a key file and an absolute heartbeat", () => {
    expect(workerMode({ SD_PIN: PIN })).toEqual({ active: false, pin: PIN })
    expect(() => workerMode({ SD_PIN: PIN, SD_WORKER_MNEMONIC_FILE: "/k" })).toThrow(/no key/)
    expect(() => workerMode({ SD_PIN: "nope" })).toThrow(/pin/)
    expect(() => workerMode({ SD_PIN: PIN }, "run")).toThrow(/key/)
    expect(() => workerMode({ SD_PIN: PIN, SD_WORKER_MNEMONIC_FILE: "/k", SD_WORKER_HEARTBEAT: "rel" }, "run")).toThrow(/heartbeat/)
    expect(workerMode({ SD_PIN: PIN, SD_WORKER_MNEMONIC_FILE: "/k", SD_WORKER_HEARTBEAT: "/hb" }, "run")).toEqual({ active: true, pin: PIN })
    expect(() => workerMode({ SD_PIN: PIN, SEALDRAW_ROUTE_FILE: "/r" })).toThrow(/scope/)
    expect(() => workerMode({ SD_PIN: PIN }, "create")).toThrow(/mode/)
  })
  it("locks per release and, optionally, per key; peers never share the key", () => {
    const me = toBech32({ key: "e1".repeat(28), stake: null }, net), other = toBech32({ key: "e2".repeat(28), stake: null }, net)
    expect(lockPaths({}, PIN, me, "/s", net)).toEqual(["/s/worker-" + PIN.slice(0, 16) + ".lock"])
    expect(lockPaths({ SD_WORKER_LOCKS: "/l" }, PIN, me, "/s", net)[1]).toBe("/l/key-" + "e1".repeat(28) + ".lock")
    expect(() => lockPaths({ SD_WORKER_LOCKS: "rel" }, PIN, me, "/s", net)).toThrow()
    expect(peerKeys({ SD_PEER_WORKER_ADDRESSES: other }, me, net)).toEqual(["e2".repeat(28)])
    expect(() => peerKeys({ SD_PEER_WORKER_ADDRESSES: me }, me, net)).toThrow(/shared/)
    // A mainnet worker refuses a testnet address.
    expect(() => peerKeys({}, me, A.NETWORKS.mainnet)).toThrow()
  })
  it("prover concurrency is a small positive integer", () => {
    expect(proverConcurrency({})).toBe(1)
    expect(proverConcurrency({ SD_PROVER_CONCURRENCY: "3" })).toBe(3)
    for (const bad of ["0", "-1", "1.5", "abc", "100"]) expect(() => proverConcurrency({ SD_PROVER_CONCURRENCY: bad })).toThrow()
  })
  it("is ready with a collateral and enough for one verification; the floor is not a cap", () => {
    const u = (q: bigint) => ({ output: { amount: [{ unit: "lovelace", quantity: String(q) }] } })
    expect(fundedFor({ reserved: {}, funds: [u(WORKER_MIN_FUNDS)] })).toBe(true)
    expect(fundedFor({ reserved: {}, funds: [u(WORKER_MIN_FUNDS - 1n)] })).toBe(false)
    expect(fundedFor({ reserved: null, funds: [u(WORKER_MIN_FUNDS)] })).toBe(false)
    expect(fundedFor({ reserved: {}, funds: [u(997_000_000n), u(1_003_000_000n)] })).toBe(true)
    // Per job: a fill needs its fee cap and change; Begin also the verification deposit.
    expect(affordable({ reserved: {}, funds: [u(5_000_000n)] }, "fill")).toBe(true)
    expect(affordable({ reserved: {}, funds: [u(5_000_000n)] }, "begin")).toBe(false)
    expect(affordable({ reserved: {}, funds: [u(A.PRESET.verifyDeposit + 4_500_000n)] }, "begin")).toBe(true)
    expect(affordable({ reserved: null, funds: [u(1_000_000_000n)] }, "fill")).toBe(false)
  })
})

describe("worker ledger", () => {
  // Any valid transaction body works; the ledger checks only hash agreement.
  const body = "84a300d9010281825820" + "00".repeat(32) + "000181825839" + "00".repeat(57) + "1a000f4240021a0001e240a0f5f6"
  const hash = resolveTxHash(body)
  const rec = (job: string, fee: string, confirmed: any = { depth: 3 }) => ({ id: "11".repeat(24), job, hash, fee, unsigned: body, confirmed })
  it("accepts worker actions under their fee caps and one contribution per draw", () => {
    expect(inspectLedger([rec("progress", "2400000")]).total).toBe(2400000n)
    expect(() => inspectLedger([rec("progress", "2500001")])).toThrow(/fee/)
    expect(() => inspectLedger([rec("contribute", "1500001")])).toThrow(/fee/)
    expect(inspectLedger([rec("contribute", "300000")]).contributions.has("11".repeat(24))).toBe(true)
    for (const job of ["create", "order", "refund", "claim", "reclaim"]) expect(() => inspectLedger([rec(job, "1")])).toThrow(/ledger/)
    // The collateral split belongs to no draw and has its own small cap.
    expect(inspectLedger([{ ...rec("collateral", "170000"), id: null }]).total).toBe(170000n)
    expect(() => inspectLedger([{ ...rec("collateral", "500001"), id: null }])).toThrow(/fee/)
    expect(() => inspectLedger([rec("collateral", "170000")])).toThrow(/ledger/)
    expect(() => inspectLedger([{ ...rec("fill", "1"), id: null }])).toThrow(/ledger/)
    expect(() => inspectLedger([{ ...rec("fill", "1"), hash: "cd".repeat(32) }])).toThrow(/ledger/)
    expect(() => inspectLedger([rec("fill", "1", null), { ...rec("fill", "1"), hash: "ef".repeat(32) }])).toThrow()
  })
})

describe.runIf(hasBlueprint)("worker choice", () => {
  const s = scripts(), m = manifest(s)
  const creator = { key: "c1".repeat(28), stake: null }, buyer = { key: "b1".repeat(28), stake: null }
  function setup() {
    const w = world(s)
    const reader = createChainReader({ provider: w.provider, manifest: m })
    const ctx = reader.ctx
    const factory = { ref: ref(7), address: { script: ctx.factory }, lovelace: 2_000_000n, assets: { [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n }, datum: { drawPolicy: ctx.policy, preset: 3n } }
    const settings = { ref: ref(8), datum: decodeDatum("settings", serializeData(settingsDatum())) }
    const make = (n: number, close: bigint) => {
      const c = P.create(ctx, { creator, seed: { ref: ref(n), address: creator, lovelace: 40_000_000n, assets: {} }, factory, settings, nowMs: T0, price: 10_000_000n, close })
      w.apply(c)
      w.apply(P.placeOrder(ctx, { terms: c.terms, owner: buyer, holder: buyer }))
      return c
    }
    const runtime: any = { chain: reader, manifest: m, net, provider: w.provider }
    return { w, reader, ctx, make, runtime }
  }
  const status = (contributions: string[] = []) => ({ contributions: new Set(contributions), deposits: new Set(), total: 0n })
  const block = (ms: bigint) => ({ time: Number(ms / 1000n), height: 6_000_000 })

  it("contributes first, starts proving at seal end, and waits for the proof before Begin", async () => {
    const { w, reader, ctx, make, runtime } = setup()
    const a = make(1, T0 + 3_600_000n)
    // Sell one ticket of a.
    let st = await reader.drawState(a.drawId)
    w.apply(P.fill(ctx, { node: st.node, order: st.orders[0], nowMs: T0 + 1000n }))
    const mesh = async () => [...await w.provider.fetchAddressUTxOs(m.drawAddress)]
    const asked: string[] = []
    let ready = false
    const prover = { ensure: (root: string) => { asked.push(root); return ready ? { state: "ready", proof: {} } : { state: "running", sinceMs: 0 } } }
    const at = a.terms.close
    let t = await choose(runtime, await mesh(), block(at), status(), new Set(), { prover, wall: Number(at) })
    expect(t).toMatchObject({ id: a.drawId, job: "contribute" })
    t = await choose(runtime, await mesh(), block(at), status([a.drawId]), new Set(), { prover, wall: Number(at) })
    expect(t).toBeUndefined()
    // Seal end: merge is chosen and the proof starts for the root the merge will fix.
    t = await choose(runtime, await mesh(), block(a.terms.sealEnd), status([a.drawId]), new Set(), { prover, wall: Number(a.terms.sealEnd) })
    expect(t).toMatchObject({ job: "merge" })
    expect(asked).toHaveLength(1)
    st = await reader.drawState(a.drawId)
    w.apply(P.merge(ctx, { nodes: [st.node], byH: st.byH, nowMs: a.terms.sealEnd }))
    expect(P.transcriptOf(ctx, (await reader.drawState(a.drawId)).node).root).toBe(asked[0])
    const notes: any[] = []
    t = await choose(runtime, await mesh(), block(a.terms.sealEnd), status([a.drawId]), new Set(), { prover, wall: Number(a.terms.sealEnd), notes })
    expect(t).toBeUndefined()
    expect(notes[0]).toMatchObject({ event: "proving", drawId: a.drawId })
    ready = true
    t = await choose(runtime, await mesh(), block(a.terms.sealEnd), status([a.drawId]), new Set(), { prover, wall: Number(a.terms.sealEnd) })
    expect(t).toMatchObject({ job: "begin" })
    // After the refund time an unsettled draw with tickets is reported as missed when it is counted.
    const late: any[] = []
    await choose(runtime, await mesh(), block(a.terms.refundAt), status([a.drawId]), new Set(), { prover, wall: Number(a.terms.refundAt), notes: late })
    expect(late).toEqual([expect.objectContaining({ event: "settlement_missed", drawId: a.drawId })])
  })

  it("contributes only to the draw whose seal window is open", async () => {
    const { w, reader, ctx, make, runtime } = setup()
    const late = make(1, T0 + 7_200_000n), early = make(2, T0 + 3_600_000n)
    for (const c of [late, early]) {
      const st = await reader.drawState(c.drawId)
      w.apply(P.fill(ctx, { node: st.node, order: st.orders[0], nowMs: T0 + 1000n }))
    }
    const mesh = await w.provider.fetchAddressUTxOs(m.drawAddress)
    // At early's close only early is in its seal window; late is still selling.
    const t = await choose(runtime, mesh, block(early.terms.close), status(), new Set(), { wall: Number(early.terms.close) })
    expect(t).toMatchObject({ id: early.drawId, job: "contribute" })
  })
})
