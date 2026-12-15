// Local-only dual-release smoke harness (spec/seal-draw-v2.md, "Local
// dual-release harness"). TEST-ADA on an isolated Yaci devnet with magic 42;
// both applied families keep the Preprod transcript domain (1), exactly as
// replay.mjs does. It deploys the pilot (V1) and V2 side by side and shows:
//
//   - V1 in drain, then recovery: no create, already placed orders still
//     filled, recovery refuses new orders, cancel works, and the V1 draw
//     reaches its timeout refund, close and reclaim with no V2 involvement;
//   - 9+ V2 creations against one referenced (never spent) factory, two of
//     them built on the same factory state and delivered together;
//   - an optional creator cap (2) enforced by the builder, the excess order
//     cancelled by its buyer;
//   - 9+ tickets on one V2 draw from three buyers, one losing fill on a stale
//     node state, one rejected resubmission of a confirmed transaction;
//   - V2 payout: contribution, merge, checkpointed verification, settle,
//     sweep, claim by the winning receipt's holder, burn of every losing
//     receipt, reclaim;
//   - timeout refunds after the real 2-hour window for V1 and V2 draws, then
//     close and reclaim of every remaining draw;
//   - execution budgets measured by the local node (Ogmios) for every
//     transaction, checked against the declared units, the project ceiling
//     and the worker guard.
//
// It takes over 2 hours of wall-clock time (the real refund window). It never
// reads .env, keys or mnemonics: every wallet is brewed in memory and funded
// by the local faucet. Evidence is written before each delivery.
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { setTimeout as wait } from "node:timers/promises"
import { Transaction } from "@meshsdk/core-cst"
import {
  MeshWallet,
  TxBuilder,
  customNetwork,
  YaciProvider,
  spend,
  mint,
  output,
  validity,
  serializeData,
  resolveTxHash,
} from "@meshsdk/core"
import { topupOnTestChain } from "../../src/test-faucet.mjs"
import { launchSettings, settingsRefFor } from "../../src/settings.ts"
import { applyFamily, applyFamilyV2 } from "../../src/seal-draw/chain/apply.mjs"
import * as P from "../../src/seal-draw/chain/plans.mjs"
import * as A from "../../src/seal-draw/chain/abi.mjs"
import * as V2 from "../../src/seal-draw/chain/abi-v2.mjs"
import { drawState, parseAddress } from "../../src/seal-draw/chain/decode.mjs"
import { slotStartMs } from "../../src/seal-draw/chain/mesh.mjs"
import { prove, beginFields } from "../../src/seal-draw/chain/steps.mjs"
import { nextStep } from "../../src/seal-draw/chain/resume.mjs"
import { buildEvaluated, classify, refStr } from "../../src/seal-draw/adapters/common.mjs"
import { GUARD } from "../../src/seal-draw/worker/worker.mjs"
import { legacyRefused } from "../../src/seal-draw/service/manifest.ts"
import {
  budgetBreaches,
  budgetSummary,
  checkLocalChain,
  localEndpoints,
  localOnlyFetch,
} from "../../src/seal-draw/devnet/local-guard.mjs"

// ---------- Guards: local endpoints only, before anything connects ----------
const endpoints = localEndpoints(process.env)
let raw
try {
  raw = readFileSync(new URL("../../../blueprint/plutus.json", import.meta.url))
} catch {
  console.error("Run just build-on-chain before the dual-release replay.")
  process.exit(2)
}
const blueprint = JSON.parse(raw)
let sha = null
try {
  sha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim()
} catch {
  /* A source archive may omit Git metadata. The blueprint digest is mandatory. */
}
globalThis.fetch = localOnlyFetch(globalThis.fetch, endpoints.origins)

const log = []
const confirmed = new Map()
const evidence = {
  harness: "seal-draw-dual-release",
  revision: sha,
  blueprint: createHash("sha256").update(raw).digest("hex"),
  network: "isolated-yaci",
  magic: 42,
  domain: A.NETWORK.magic,
  started: new Date().toISOString(),
  complete: false,
  checks: [],
  log,
}
mkdirSync("build", { recursive: true })
const path = "build/seal-draw-dual-" + Date.now() + ".json"
const save = () =>
  writeFileSync(path, JSON.stringify(evidence, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n")
const check = (name, detail = {}) => {
  evidence.checks.push({ name, ...detail })
  save()
  console.log("CHECK", name)
}

const provider = new YaciProvider(endpoints.indexer, endpoints.admin)
const socket = new WebSocket(endpoints.ogmios)
await new Promise((ok, bad) => {
  socket.onopen = ok
  socket.onerror = () => bad(Error("Ogmios connection failed"))
})
// One multiplexed JSON-RPC channel: replies are matched by id.
let seq = 0
const pending = new Map()
socket.onmessage = ({ data }) => {
  const response = JSON.parse(data)
  const waiter = pending.get(response.id)
  if (!waiter) return
  pending.delete(response.id)
  clearTimeout(waiter.timeout)
  if (response.error) waiter.bad(Error(waiter.method + ": " + JSON.stringify(response.error).slice(0, 560)))
  else waiter.ok(response.result)
}
const rpc = (method, params) =>
  new Promise((ok, bad) => {
    const id = ++seq
    const timeout = setTimeout(() => {
      pending.delete(id)
      bad(Error("Ogmios reply missing for " + method))
    }, 25000)
    pending.set(id, { ok, bad, timeout, method })
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
  })
const tip = () => provider.get("blocks/latest")
let stage = "identity"
try {
  const genesis = await rpc("queryNetwork/genesisConfiguration", { era: "shelley" })
  const block = await tip()
  const limits = await rpc("queryLedgerState/protocolParameters", {})
  const start = checkLocalChain({ genesis, block, params: limits })
  evidence.node = {
    start: genesis.startTime,
    version: limits.version,
    maxTxSize: limits.maxTransactionSize.bytes,
    ogmios: "evaluateTransaction",
    height: block.height,
  }
  console.log("Isolated Yaci identity confirmed", JSON.stringify(evidence.node), path)
  const network = customNetwork({
    name: "devnet",
    magic: 42,
    systemStart: start,
    slotLengthMs: 1000,
    epochLength: Number(genesis.epochLength) || 600,
  })
  const builder = new TxBuilder({ provider, network, evaluator: null })
  const now = async () => BigInt((await tip()).time) * 1000n
  const toLocal = (slot) => String((slotStartMs(slot) - BigInt(start)) / 1000n)
  // Plans use absolute POSIX times. Translate only the validity interval into
  // slots of this fresh local genesis; terms and deadlines are never changed.
  const meshBuilder = {
    build(parts, options) {
      const local = parts.map((part) => {
        if (part.kind !== "validity") return part
        const v = { ...part }
        for (const k of ["invalidBefore", "invalidHereafter"]) if (v[k] != null) v[k] = toLocal(v[k])
        return v
      })
      return builder.build(local, options)
    },
  }
  const evalTx = async (tx) =>
    (await rpc("evaluateTransaction", { transaction: { cbor: tx } })).map((r) => ({
      tag: r.validator.purpose,
      index: r.validator.index,
      mem: r.budget.memory,
      steps: r.budget.cpu,
    }))
  const until = async (deadline) => {
    const stop = Date.now() + Number(deadline - (await now())) + 90000
    for (;;) {
      const t = await now()
      if (t >= deadline) return
      assert(Date.now() < stop, "local chain stopped advancing")
      await wait(Math.min(15000, Number(deadline - t)))
    }
  }
  async function account(name, ada) {
    stage = "local funding " + name
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: MeshWallet.brew() },
    })
    await wallet.init()
    const address = await wallet.getChangeAddress()
    assert(address.startsWith("addr_test1"))
    const utxos = () => provider.fetchAddressUTxOs(address)
    const chunks = [5]
    for (let left = ada; left > 0; left -= 100) chunks.push(Math.min(100, left))
    for (const amount of chunks) {
      const before = (await utxos()).length
      await topupOnTestChain(provider, address, String(amount))
      for (let i = 0; i < 60 && (await utxos()).length === before; i++) await wait(500)
      assert.equal((await utxos()).length, before + 1)
    }
    const payer = async () => ({
      changeAddress: address,
      utxos: (await utxos()).filter((u) => !u.output.scriptRef && !u.output.scriptHash),
    })
    return { name, wallet, address, utxos, payer, owner: parseAddress(address) }
  }
  const fund = async (actor) => {
    const choices = (await actor.payer()).utxos.filter((u) => u.output.amount.length === 1)
    return choices.sort((a, b) => Number(b.output.amount[0].quantity) - Number(a.output.amount[0].quantity))[0]
  }

  // ---------- Delivery in three steps: prepare, deliver, confirm ----------
  async function prepare(label, actor, built, extra = {}) {
    stage = label
    if (!built.signedTx) await built.sign({ signers: actor.wallet })
    const tx = built.signedTx
    const hash = resolveTxHash(tx)
    assert.equal(hash, built.txHash)
    const measured = built.redeemers.length ? await evalTx(tx) : []
    assert.equal(measured.length, built.redeemers.length)
    const row = {
      label,
      action: extra.action ?? label,
      signer: actor.name,
      hash,
      bytes: tx.length / 2,
      fee: Number(built.fee),
      mem: measured.reduce((a, b) => a + b.mem, 0),
      cpu: measured.reduce((a, b) => a + b.steps, 0),
      declaredMem: Number(built.exUnits.mem),
      declaredCpu: Number(built.exUnits.steps),
      redeemers: measured,
      ...extra,
    }
    const breaches = budgetBreaches(row, GUARD)
    assert.deepEqual(breaches, [], "outside budget: " + JSON.stringify(row))
    return { row, tx, hash, built }
  }
  async function deliver(p) {
    stage = p.row.label
    log.push(p.row)
    save() // the original hash is persisted before delivery; never resent on an uncertain retry
    assert.equal(await provider.submitTx(p.tx), p.hash)
    p.row.delivered = true
  }
  async function confirm(p) {
    stage = p.row.label
    const { row, tx, hash, built } = p
    for (let i = 0; i < 120; i++) {
      await wait(800)
      const observed = await provider.fetchUTxOs(hash).catch(() => [])
      if (!observed.length) continue
      const receipt = await provider.get("txs/" + hash)
      const depth = Number((await tip()).height) - Number(receipt.block_height) + 1
      if (depth < 3) continue
      assert.equal(receipt.invalid, false)
      assert.equal(receipt.hash, hash)
      assert.equal(Number(receipt.fees), row.fee)
      const canonical = await provider.get("blocks/" + receipt.block_height)
      assert.equal(canonical.slot, receipt.slot)
      const txs = await provider.get("blocks/" + receipt.block_height + "/txs")
      assert(txs.some((t) => t.tx_hash === hash))
      // Yaci returns zero for an absent bound. Read the actual signed interval.
      const body = Transaction.fromCbor(tx).body()
      const lower = body.validityStartInterval(),
        upper = body.ttl()
      if (lower != null) {
        assert.equal(Number(lower), Number(receipt.validity_interval_start))
        assert(Number(lower) <= Number(receipt.slot))
      }
      if (upper != null) {
        assert.equal(Number(upper), Number(receipt.ttl))
        assert(Number(receipt.slot) < Number(upper))
      }
      row.validFrom = lower ?? null
      row.validUntil = upper ?? null
      for (const o of built.outputs) {
        const actual = observed.find((u) => u.input.outputIndex === o.outputIndex)?.output
        assert.equal(actual?.address, o.address)
        assert.equal(actual.plutusData ?? null, o.datum?.data.content ?? null)
        const signedDatum = body.outputs()[o.outputIndex].datum()?.asInlineData()?.toCbor()
        assert.equal(actual.plutusData ?? null, signedDatum ?? null)
        assert.equal(actual.amount.length, Object.keys(o.value).length)
        for (const [unit, qty] of Object.entries(o.value))
          assert.equal(BigInt(actual.amount.find((x) => x.unit === unit)?.quantity ?? 0), qty)
      }
      Object.assign(row, { slot: receipt.slot, block: canonical.hash, depth, verified: true })
      save()
      console.log(JSON.stringify({ ...row, redeemers: row.redeemers.length }))
      for (const u of observed) confirmed.set(refStr(u.input), u)
      return observed
    }
    throw Error("No verified inclusion for " + hash)
  }
  const post = async (label, actor, built, extra = {}) => {
    const p = await prepare(label, actor, built, extra)
    await deliver(p)
    return confirm(p)
  }
  // A delivery the node must refuse. It is logged as rejected, never confirmed.
  // `alreadyOnChain` is set only for the resubmission of a confirmed transaction.
  async function refused(p, why, { alreadyOnChain = false } = {}) {
    stage = p.row.label
    const row = { ...p.row, expected: "rejected: " + why, verified: false, delivered: false }
    log.push(row)
    save()
    let error = null
    try {
      await provider.submitTx(p.tx)
    } catch (e) {
      error = String(e?.message ?? e).slice(0, 300)
    }
    assert(error, row.label + " was accepted but must be rejected (" + why + ")")
    await wait(6000)
    const seen = (await provider.fetchUTxOs(p.hash).catch(() => [])).length > 0
    assert.equal(seen, alreadyOnChain, alreadyOnChain ? "the confirmed transaction disappeared" : "a rejected transaction appeared on chain")
    row.rejected = error
    save()
  }
  const data = (value) => ({ type: "CBOR", content: serializeData(value) })

  // ---------- Actors (in-memory wallets, local faucet only) ----------
  const admin = await account("operator", 200)
  const creatorV1 = await account("creator-v1", 40)
  const creatorA = await account("creator-a", 120)
  const creatorB = await account("creator-b", 120)
  const buyers = [await account("buyer-1", 120), await account("buyer-2", 120), await account("buyer-3", 120)]
  const worker = await account("worker", 120)
  const worker2 = await account("worker-2", 40)

  // ---------- Release 1 (the pilot): Settings, family, bootstrap, carrier ----------
  async function deploySettings(label) {
    stage = label
    const launch = await launchSettings({ wallet: admin.wallet, network, provider })
    const setting = settingsRefFor(launch.deployment, 0)
    const outs = await post(label, admin, launch.built)
    const utxo = outs.find(
      (u) =>
        u.output.address === setting.address &&
        u.output.amount.some((v) => v.unit === setting.policyId + setting.tokenName && v.quantity === "1"),
    )
    assert(utxo, "missing Settings output")
    return { setting, mesh: utxo }
  }
  async function carrier(label, family, ctx) {
    stage = label
    const built = await builder.build(
      [output({ address: admin.address, value: { lovelace: 70000000n }, scriptRef: { code: family.draw.code, version: "V3" } })],
      { payer: await admin.payer() },
    )
    const [reference] = await post(label, admin, built)
    assert.equal(reference.output.scriptHash, ctx.policy)
    assert(reference.output.scriptRef, "reference bytes are unavailable")
    return reference
  }

  const s1 = await deploySettings("v1 settings")
  const boot1 = await fund(admin)
  stage = "v1 family"
  const fam1 = applyFamily(blueprint, {
    bootstrapRef: boot1.input,
    settingsPolicy: s1.setting.policyId,
    settingsName: s1.setting.tokenName,
    magic: A.NETWORK.magic,
  })
  const ctx1 = { policy: fam1.draw.policy, factory: fam1.factory.hash, magic: A.NETWORK.magic, release: 1, presetId: A.PRESET.id }
  const t1 = await now()
  // The pilot bootstrap carries a validity interval, exactly as replay.mjs builds it.
  const v1BootBuilt = await builder.build(
    [
      spend.pubKey({ utxo: boot1 }),
      mint.plutus({
        script: { code: fam1.factory.code, version: "V3" },
        policyId: ctx1.factory,
        assets: { [A.FACTORY_TOKEN_HEX]: 1n },
        redeemer: { data: data(A.C()), exUnits: { mem: 600000, steps: 250000000 } },
      }),
      output({
        address: fam1.factory.address,
        value: { lovelace: 3000000n, [ctx1.factory + A.FACTORY_TOKEN_HEX]: 1n },
        datum: {
          type: "inline",
          data: data(A.factoryState({ drawPolicy: ctx1.policy, preset: 1n, remaining: 8n, admissionsEnd: t1 + A.PRESET.admissionsMs })),
        },
      }),
      validity({ from: Number(t1), until: Number(t1 + P.TX_TTL_MS) }),
    ],
    { payer: await admin.payer() },
  )
  const [factory1Utxo] = await post("v1 bootstrap", admin, v1BootBuilt)
  const factory1 = classify(factory1Utxo, ctx1)
  assert.equal(factory1.kind, "factory")
  const ref1 = await carrier("v1 carrier", fam1, ctx1)
  const scripts1 = { draw: { reference: ref1 }, factory: { code: fam1.factory.code } }
  evidence.v1 = { factory: ctx1.factory, policy: ctx1.policy, settings: refStr(s1.mesh.input), carrier: refStr(ref1.input) }

  const planBuild = async (scripts, plan, actor, payer, rebuild = true) => {
    stage = plan.action
    return buildEvaluated({ meshBuilder, evaluate: evalTx, plan, scripts, payer: payer ?? (await actor.payer()), rebuild })
  }
  const sendWith = (scripts) => async (plan, actor, extra = {}) => {
    const { built } = await planBuild(scripts, plan, actor)
    return post(extra.label ?? plan.action, actor, built, { action: plan.action, ...extra })
  }
  const send1 = sendWith(scripts1)
  // Live state of one draw, through outputs verified against the signed body
  // (Yaci's address index can attach a synthetic dataHash; see replay.mjs).
  const liveOf = (ctx, address) => async (drawId) =>
    drawState(
      (await provider.fetchAddressUTxOs(address)).map((u) => {
        const original = confirmed.get(refStr(u.input))
        assert(original, "no verified transaction output for this live ref")
        assert.equal(original.output.plutusData, u.output.plutusData)
        assert.equal(original.output.address, u.output.address)
        const values = (o) => o.amount.map((a) => [a.unit, a.quantity]).sort()
        assert.deepEqual(values(original.output), values(u.output))
        return classify(original, ctx)
      }),
      drawId,
    )
  const live1 = liveOf(ctx1, fam1.draw.address)

  // V1 draw L is created while V1 is still the current release.
  const createdL = P.create(ctx1, {
    creator: creatorV1.owner,
    seed: classify(await fund(creatorV1), ctx1),
    factory: factory1,
    settings: { mesh: s1.mesh, ref: s1.mesh.input },
    nowMs: await now(),
  })
  const L = createdL.drawId
  await send1(createdL, creatorV1, { label: "v1 create L", release: 1 })
  const orderFor = async (ctx, send, drawId, buyer, label, release) => {
    const o = P.placeOrder(ctx, { drawId, owner: buyer.owner, holder: buyer.owner })
    const lower = await now()
    o.validity = { fromMs: lower, untilMs: lower + P.TX_TTL_MS }
    return send(o, buyer, { label, release })
  }
  // Two orders placed before V2 exists.
  await orderFor(ctx1, send1, L, buyers[0], "v1 order L#1", 1)
  await orderFor(ctx1, send1, L, buyers[1], "v1 order L#2", 1)

  // ---------- Release 2: separate Settings, family, bootstrap, carrier ----------
  const s2 = await deploySettings("v2 settings")
  const boot2 = await fund(admin)
  stage = "v2 family"
  const fam2 = applyFamilyV2(blueprint, {
    bootstrapRef: boot2.input,
    settingsPolicy: s2.setting.policyId,
    settingsName: s2.setting.tokenName,
    magic: A.NETWORK.magic,
  })
  const ctx2 = { policy: fam2.draw.policy, factory: fam2.factory.hash, magic: A.NETWORK.magic, release: 2, presetId: V2.PRESET_V2.id }
  assert.notEqual(ctx2.policy, ctx1.policy)
  assert.notEqual(ctx2.factory, ctx1.factory)
  // V2 bootstrap: any redeemer, one token, an inline FactoryV2 datum, no validity bound.
  const v2BootBuilt = await builder.build(
    [
      spend.pubKey({ utxo: boot2 }),
      mint.plutus({
        script: { code: fam2.factory.code, version: "V3" },
        policyId: ctx2.factory,
        assets: { [A.FACTORY_TOKEN_HEX]: 1n },
        redeemer: { data: data(A.C()), exUnits: { mem: 600000, steps: 250000000 } },
      }),
      output({
        address: fam2.factory.address,
        value: { lovelace: 3000000n, [ctx2.factory + A.FACTORY_TOKEN_HEX]: 1n },
        datum: { type: "inline", data: data(V2.factoryStateV2({ drawPolicy: ctx2.policy })) },
      }),
    ],
    { payer: await admin.payer() },
  )
  const [factory2Utxo] = await post("v2 bootstrap", admin, v2BootBuilt)
  const factory2 = classify(factory2Utxo, ctx2)
  assert.equal(factory2.kind, "factory")
  assert.equal(Number(factory2.datum.preset), 2)
  const ref2 = await carrier("v2 carrier", fam2, ctx2)
  const scripts2 = { draw: { reference: ref2 }, factory: { code: fam2.factory.code } }
  const send2 = sendWith(scripts2)
  const live2 = liveOf(ctx2, fam2.draw.address)
  evidence.v2 = { factory: ctx2.factory, policy: ctx2.policy, settings: refStr(s2.mesh.input), carrier: refStr(ref2.input), factoryRef: refStr(factory2.ref) }

  // ---------- V1 drain: no create; placed orders still fill; new orders allowed ----------
  assert.deepEqual(legacyRefused("drain"), ["create"])
  check("v1 drain refuses create only", { refused: legacyRefused("drain") })
  let l = await live1(L)
  assert.equal(l.orders.length, 2)
  const fillL1 = P.fill(ctx1, { node: l.node, order: l.orders[0], nowMs: await now() })
  await send1(fillL1, worker, { label: "v1 drain fill L#1", release: 1 })
  await orderFor(ctx1, send1, L, buyers[2], "v1 drain order L#3", 1)
  // ---------- V1 recovery: no create, no order; fill and cancel continue ----------
  assert.deepEqual(legacyRefused("recovery"), ["create", "order"])
  check("v1 recovery refuses create and order", { refused: legacyRefused("recovery") })
  l = await live1(L)
  assert.equal(l.orders.length, 2)
  const fillL2 = P.fill(ctx1, { node: l.node, order: l.orders[0], nowMs: await now() })
  await send1(fillL2, worker, { label: "v1 recovery fill L#2", release: 1 })
  l = await live1(L)
  assert.equal(l.orders.length, 1)
  const cancelOwner = buyers.find((b) => b.owner.key === l.orders[0].datum.owner.key)
  await send1(P.cancel(ctx1, { order: l.orders[0] }), cancelOwner, { label: "v1 recovery cancel", release: 1 })
  l = await live1(L)
  assert.equal(l.orders.length, 0)
  assert.equal(Number(l.node.datum.sold), 2)
  check("v1 fills already placed orders and cancels without any V2 transaction")

  // ---------- 9+ V2 creations against one referenced factory ----------
  const factoryBefore = JSON.stringify((await provider.fetchAddressUTxOs(fam2.factory.address)).map((u) => [refStr(u.input), u.output.amount, u.output.plutusData]))
  const createV2 = async (creator, maxIssued) =>
    P.create(ctx2, {
      creator: creator.owner,
      seed: classify(await fund(creator), ctx2),
      factory: factory2,
      settings: { mesh: s2.mesh, ref: s2.mesh.input },
      nowMs: await now(),
      ...(maxIssued == null ? {} : { maxIssued }),
    })
  // Two creators build on the same factory state; both are delivered before either confirms.
  const planP = await createV2(creatorA)
  const planR = await createV2(creatorB)
  const prepP = await prepare("v2 create P (concurrent)", creatorA, (await planBuild(scripts2, planP, creatorA)).built, { action: "create", release: 2 })
  const prepR = await prepare("v2 create R (concurrent)", creatorB, (await planBuild(scripts2, planR, creatorB)).built, { action: "create", release: 2 })
  await deliver(prepP)
  await deliver(prepR)
  await confirm(prepP)
  await confirm(prepR)
  check("two V2 creations on the same factory state both confirm", { draws: [planP.drawId, planR.drawId] })
  const drawsV2 = [planP.drawId, planR.drawId]
  const refundAtV2 = new Map([[planR.drawId, planR.terms.refundAt]])
  const planK = await createV2(creatorA, 2)
  assert.equal(planK.terms.maxIssued, 2n)
  assert.equal(planP.terms.maxIssued, V2.MAX_TICKETS)
  await send2(planK, creatorA, { label: "v2 create K (cap 2)", release: 2 })
  drawsV2.push(planK.drawId)
  refundAtV2.set(planK.drawId, planK.terms.refundAt)
  for (let i = 0; i < 6; i++) {
    const creator = i % 2 ? creatorB : creatorA
    const plan = await createV2(creator)
    await send2(plan, creator, { label: "v2 create E" + (i + 1), release: 2 })
    drawsV2.push(plan.drawId)
    refundAtV2.set(plan.drawId, plan.terms.refundAt)
  }
  assert(drawsV2.length >= 9)
  const factoryAfter = JSON.stringify((await provider.fetchAddressUTxOs(fam2.factory.address)).map((u) => [refStr(u.input), u.output.amount, u.output.plutusData]))
  assert.equal(factoryAfter, factoryBefore)
  check("9 V2 creations; the factory UTxO is unspent and unchanged", { count: drawsV2.length, factory: refStr(factory2.ref) })
  const [P2, R2, K2, ...empties] = drawsV2

  // ---------- 9 tickets on P from three buyers, with contention and replay ----------
  for (let i = 0; i < 9; i++) await orderFor(ctx2, send2, P2, buyers[i % 3], "v2 order P#" + (i + 1), 2)
  let p = await live2(P2)
  assert.equal(p.orders.length, 9)
  // Two fills built on the same node state by two workers: one wins, the other is refused.
  const nowC = await now()
  const winFill = P.fill(ctx2, { node: p.node, order: p.orders[0], nowMs: nowC })
  const loseFill = P.fill(ctx2, { node: p.node, order: p.orders[1], nowMs: nowC })
  const prepWin = await prepare("v2 fill P#0", worker, (await planBuild(scripts2, winFill, worker)).built, { action: "fill", release: 2, index: 0 })
  const prepLose = await prepare("v2 fill P stale", worker2, (await planBuild(scripts2, loseFill, worker2)).built, { action: "fill", release: 2 })
  await deliver(prepWin)
  await confirm(prepWin)
  await refused({ ...prepLose, row: { ...prepLose.row, action: "fill-stale" } }, "spends a node state that is already consumed")
  await refused({ ...prepWin, row: { ...prepWin.row, label: "v2 fill P#0 resubmitted", action: "fill-resubmit", index: undefined } }, "already confirmed", { alreadyOnChain: true })
  check("contention: the stale fill and the resubmission are refused by the node")
  for (let i = 1; i < 9; i++) {
    p = await live2(P2)
    const f = P.fill(ctx2, { node: p.node, order: p.orders[0], nowMs: await now() })
    await send2(f, i % 2 ? worker2 : worker, { label: "v2 fill P#" + i, release: 2, index: i })
  }
  p = await live2(P2)
  assert.equal(Number(p.node.datum.sold), 9)
  assert.equal(p.orders.length, 0)
  check("9 tickets on one V2 draw", { sold: 9 })

  // ---------- R: tickets for the V2 timeout refund ----------
  for (let i = 0; i < 2; i++) {
    await orderFor(ctx2, send2, R2, buyers[i], "v2 order R#" + (i + 1), 2)
    const r = await live2(R2)
    await send2(P.fill(ctx2, { node: r.node, order: r.orders[0], nowMs: await now() }), worker, { label: "v2 fill R#" + i, release: 2 })
  }
  // ---------- K: creator cap 2; the third order cannot be filled and is cancelled ----------
  for (let i = 0; i < 3; i++) await orderFor(ctx2, send2, K2, buyers[i], "v2 order K#" + (i + 1), 2)
  for (let i = 0; i < 2; i++) {
    const k = await live2(K2)
    await send2(P.fill(ctx2, { node: k.node, order: k.orders[0], nowMs: await now() }), worker, { label: "v2 fill K#" + i, release: 2 })
  }
  let k = await live2(K2)
  assert.equal(Number(k.node.datum.sold), 2)
  assert.equal(k.orders.length, 1)
  assert.throws(() => P.fill(ctx2, { node: k.node, order: k.orders[0], nowMs: Date.now() }), /sold out/)
  const kOwner = buyers.find((b) => b.owner.key === k.orders[0].datum.owner.key)
  await send2(P.cancel(ctx2, { order: k.orders[0] }), kOwner, { label: "v2 cancel K#3", release: 2 })
  check("creator cap 2: the third fill is refused by the builder and the order is cancelled")

  // ---------- V2 payout on P ----------
  const termsP = planP.terms
  console.log("Waiting for P close", new Date(Number(termsP.close)).toISOString())
  await until(termsP.close)
  await send2(P.contribute(ctx2, { node: (await live2(P2)).node, nonce: randomBytes(32).toString("hex"), nowMs: await now() }), buyers[0], { label: "v2 contribute P", release: 2 })
  await until(termsP.sealEnd)
  await send2(P.merge(ctx2, { node: (await live2(P2)).node, nowMs: await now() }), worker, { label: "v2 merge P", release: 2 })
  const frozen = await live2(P2)
  const proof = prove(P.transcriptOf(ctx2, frozen.node))
  const anchor = classify(await fund(worker), ctx2)
  await send2(P.begin(ctx2, { pot: frozen.pot, node: frozen.node, anchor, proof: beginFields(proof), nowMs: await now() }), worker, { label: "v2 begin P", release: 2 })
  let progressCount = 0
  for (;;) {
    const s = await live2(P2)
    const [verify] = s.verifies
    const phase = verify.datum.phase
    if (phase.kind === "done") break
    assert(++progressCount <= 40, "verification checkpoint ceiling")
    const nowMs = await now()
    const payer = await worker.payer()
    const stepPlan = (step) => P.progress(ctx2, { pot: s.pot, verify, step, next: { ...verify.datum, phase: step.next }, nowMs })
    const fits = async (step) => {
      const r = await planBuild(scripts2, stepPlan(step), worker, payer, false)
      return r.mem <= GUARD.mem && r.steps <= GUARD.cpu && r.built.tx.length / 2 + 104 <= GUARD.bytes
    }
    const { candidate, evaluations } = await nextStep(proof, phase, fits)
    await send2(stepPlan(candidate), worker, { label: "v2 progress P", release: 2, checkpoint: progressCount, phase: phase.kind, bit: phase.bit, n: candidate.n, evaluations })
  }
  const done = await live2(P2)
  const settled = P.settle(ctx2, { pot: done.pot, node: done.node, verify: done.verifies[0], nowMs: await now() })
  await send2(settled, worker, { label: "v2 settle P", release: 2 })
  const winner = settled.winner
  assert(winner >= 0 && winner < 9)
  const paid = await live2(P2)
  assert.equal(paid.pot.datum.status.winner, winner)
  await send2(P.sweep(ctx2, { pot: paid.pot, node: paid.node }), worker, { label: "v2 sweep P", release: 2 })
  const receiptsOf = async (ctx, drawId, count) => {
    const out = []
    for (let i = 0; i < count; i++) {
      const name = A.receiptName(drawId, i)
      const unit = ctx.policy + name
      let held = null
      for (const b of buyers) {
        const u = (await b.utxos()).find((x) => x.output.amount.some((a) => a.unit === unit && a.quantity === "1"))
        if (u) held = { buyer: b, utxo: u, name, index: i }
      }
      assert(held, "receipt " + i + " is not held by a buyer")
      out.push(held)
    }
    return out
  }
  const receiptsP = await receiptsOf(ctx2, P2, 9)
  const win = receiptsP[winner]
  const claimOuts = await send2(P.claim(ctx2, { pot: (await live2(P2)).pot, receipt: classify(win.utxo, ctx2) }), win.buyer, { label: "v2 claim P", release: 2 })
  const prize = A.prizeAt(9)
  assert.equal(prize, 48_000_000n)
  assert.equal(claimOuts[1].output.address, win.buyer.address)
  assert.equal(BigInt(claimOuts[1].output.amount.find((a) => a.unit === "lovelace").quantity), prize)
  check("V2 payout of 48 tADA to the winning receipt's holder", { winner, holder: win.buyer.name })
  for (const r of receiptsP) {
    if (r.index === winner) continue
    const pot = (await live2(P2)).pot
    await send2(P.burnLosing(ctx2, { pot, receipt: classify(r.utxo, ctx2), name: r.name }), r.buyer, { label: "v2 burn losing P#" + r.index, release: 2 })
  }
  await send2(P.reclaim(ctx2, { pot: (await live2(P2)).pot }), creatorA, { label: "v2 reclaim P", release: 2 })
  assert(!(await live2(P2)).pot)

  // ---------- Timeout refunds after the real 2-hour window ----------
  // Wait for the latest window among every draw still open (L, R, K and the empties).
  const refundAt = [createdL.terms.refundAt, ...refundAtV2.values()]
  const lastRefund = refundAt.reduce((a, b) => (a > b ? a : b))
  console.log("Waiting for the refund window", new Date(Number(lastRefund)).toISOString())
  await until(lastRefund + 1000n)
  async function refundAll(ctx, send, live, drawId, count, creator, release, tag) {
    const receipts = await receiptsOf(ctx, drawId, count)
    for (const r of receipts) {
      const s = await live(drawId)
      const outs = await send(P.refund(ctx, { node: s.node, pot: s.pot, receipt: classify(r.utxo, ctx), name: r.name, nowMs: await now() }), r.buyer, { label: tag + " refund #" + r.index, release })
      assert.equal(outs[1].output.address, r.buyer.address)
      assert.equal(BigInt(outs[1].output.amount.find((a) => a.unit === "lovelace").quantity), A.PRESET.price)
    }
    const s = await live(drawId)
    await send(P.close(ctx, { pot: s.pot, node: s.node, nowMs: await now() }), worker, { label: tag + " close", release })
    await send(P.reclaim(ctx, { pot: (await live(drawId)).pot }), creator, { label: tag + " reclaim", release })
    assert(!(await live(drawId)).pot)
  }
  await refundAll(ctx1, send1, live1, L, 2, creatorV1, 1, "v1 L")
  check("V1 timeout refund, close and reclaim with V2 untouched")
  await refundAll(ctx2, send2, live2, R2, 2, creatorB, 2, "v2 R")
  await refundAll(ctx2, send2, live2, K2, 2, creatorA, 2, "v2 K")
  check("V2 timeout refunds, close and reclaim")
  for (const [i, d] of empties.entries()) {
    const creator = i % 2 ? creatorB : creatorA
    const s = await live2(d)
    await send2(P.close(ctx2, { pot: s.pot, node: s.node, nowMs: await now() }), worker, { label: "v2 close E" + (i + 1), release: 2 })
    await send2(P.reclaim(ctx2, { pot: (await live2(d)).pot }), creator, { label: "v2 reclaim E" + (i + 1), release: 2 })
  }
  check("every empty V2 draw closed and reclaimed")
  const leftover1 = (await provider.fetchAddressUTxOs(fam1.draw.address)).filter((u) => u.output.amount.some((a) => a.unit.startsWith(ctx1.policy)))
  const leftover2 = (await provider.fetchAddressUTxOs(fam2.draw.address)).filter((u) => u.output.amount.some((a) => a.unit.startsWith(ctx2.policy)))
  assert.equal(leftover1.length + leftover2.length, 0)
  const verified = log.filter((r) => r.verified)
  const fills = verified.filter((r) => r.action === "fill" && r.index != null)
  evidence.result = {
    transactions: verified.length,
    rejected: log.filter((r) => r.rejected).length,
    v2Creations: verified.filter((r) => r.action === "create" && r.release === 2).length,
    v2TicketsOnP: 9,
    progressCount,
    fillIndex0: fills.find((r) => r.index === 0) && { mem: fills.find((r) => r.index === 0).mem, cpu: fills.find((r) => r.index === 0).cpu },
    fillIndex8: fills.find((r) => r.index === 8) && { mem: fills.find((r) => r.index === 8).mem, cpu: fills.find((r) => r.index === 8).cpu },
    budgets: budgetSummary(verified),
    guard: GUARD,
    fees: verified.reduce((a, b) => a + b.fee, 0),
    prize: prize.toString(),
    winner,
  }
  evidence.complete = true
  evidence.finished = new Date().toISOString()
  save()
  console.log("PASS isolated dual-release SealDraw replay", JSON.stringify(evidence.result))
} catch (e) {
  evidence.stoppedAt = stage
  save()
  console.error("Stopped at", stage, (e?.message ?? "failure").slice(0, 580))
  process.exitCode = 1
} finally {
  socket.close()
}
