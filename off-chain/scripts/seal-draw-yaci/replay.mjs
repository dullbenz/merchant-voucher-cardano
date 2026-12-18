// SealDraw V3 end-to-end replay on an isolated local Yaci node (magic 42).
//
// A TEST INSTANCE of the real compiled V3 scripts: the same blueprint, applied
// as chain/apply.mjs does but with the devnet magic and short test timing (sale
// just over the script's 10-minute floor, 60 s seal, 10-minute settlement
// window, 334 squarings/s so T = 60 s × 334 = 20,040), so its hashes differ from every release.
// Everything runs through the node: Settings, verifier registration, reference
// scripts, factory, and two draws (one settled with a real chiavdf proof and
// claimed, one timed out and refunded). Lovelace is accounted exactly per
// transaction and per draw. Execution units, sizes and fees of every
// transaction go to build/seal-draw-v3-node-<time>.json. Local endpoints only;
// no wallet bridge, release, manifest or HTTP route.
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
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
  certificate,
  serializeData,
  serializeRewardAddress,
  resolveTxHash,
} from "@meshsdk/core"
import { topupOnTestChain } from "../../src/test-faucet.mjs"
import { launchSettings, settingsRefFor } from "../../src/settings.ts"
import { meshScript } from "../../src/seal-draw/chain/apply.mjs"
import * as P from "../../src/seal-draw/chain/plans.mjs"
import * as A from "../../src/seal-draw/chain/abi.mjs"
import { decodeDatum, drawState, parseAddress } from "../../src/seal-draw/chain/decode.mjs"
import { PROVISIONAL_UNITS } from "../../src/seal-draw/chain/mesh.mjs"
import { prove, beginFields } from "../../src/seal-draw/chain/steps.mjs"
import { nextStep } from "../../src/seal-draw/chain/resume.mjs"
import { buildEvaluated, classify, evaluationError, refStr } from "../../src/seal-draw/adapters/common.mjs"
import { GUARD } from "../../src/seal-draw/worker/worker.mjs"

/** Test timing of this instance (whole seconds). */
const TEST_TIMING = Object.freeze({ sealMs: 60_000n, settleMs: 600_000n, rate: 334n })
/** Creator-chosen sale length and price; uncapped, so a fill may split a shard. The script's sale floor is 10 minutes. */
const SALE_MS = 660_000n
const PRICE = 10_000_000n
const CAP = undefined
const MAGIC = 42
/** Settings of the instance: unpaused, exactly the script's hard bounds. */
const SETTINGS = { pauseNewDraws: false, minSaleMs: 600_000, maxSaleMs: 2_592_000_000, minTicketPrice: 7_000_000 }

const { INDEXER_URL, YACI_ADMIN_URL, OGMIOS_URL } = process.env
assert.match(INDEXER_URL ?? "", /^http:\/\/(localhost|127\.0\.0\.1):[0-9]+\/api\/v1\/$/)
assert.match(YACI_ADMIN_URL ?? "", /^http:\/\/(localhost|127\.0\.0\.1):[0-9]+$/)
assert.match(OGMIOS_URL ?? "", /^ws:\/\/(localhost|127\.0\.0\.1):[0-9]+$/)
let raw
try {
  raw = readFileSync(new URL("../../../blueprint/plutus.json", import.meta.url))
} catch {
  console.error("Run just build-on-chain before the node replay.")
  process.exit(2)
}
const blueprint = JSON.parse(raw)
let sha = null
try {
  sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
} catch {
  /* A source archive may omit Git metadata. The blueprint digest is mandatory. */
}
const big = (_, v) => (typeof v === "bigint" ? v.toString() : v)
const log = []
const confirmed = new Map()
const evidence = {
  instance: "TEST INSTANCE (devnet magic and test timing; not a release)",
  revision: sha,
  blueprint: createHash("sha256").update(raw).digest("hex"),
  network: "isolated-yaci",
  magic: MAGIC,
  timing: TEST_TIMING,
  terms: { saleMs: SALE_MS, price: PRICE, cap: CAP },
  started: new Date().toISOString(),
  complete: false,
  log,
}
mkdirSync("build", { recursive: true })
const path = "build/seal-draw-v3-node-" + Date.now() + ".json"
const save = () => writeFileSync(path, JSON.stringify(evidence, big, 2) + "\n")

// ---------- The family, applied as chain/apply.mjs does, with magic 42 ----------
function applyParam(bp, module, validator, cbor) {
  const dir = mkdtempSync(resolve(tmpdir(), "seal-draw-replay-"))
  try {
    writeFileSync(resolve(dir, "in.json"), JSON.stringify(bp))
    const run = spawnSync("aiken", ["blueprint", "apply", "-i", "in.json", "-o", "out.json", "-m", module, "-v", validator, cbor], { cwd: dir, encoding: "utf8" })
    if (run.status !== 0) throw Error("aiken blueprint apply failed: " + (run.stderr || run.error?.message || "").slice(-400))
    return JSON.parse(readFileSync(resolve(dir, "out.json")))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const pick = (bp, title) => bp.validators.find((v) => v.title === title) ?? assert.fail("blueprint lacks " + title)
function applyTestFamily({ bootstrapRef, settingsPolicy, settingsName }) {
  const verifier = pick(blueprint, "seal_draw_verifier.seal_draw_verifier.withdraw")
  let bp = applyParam(blueprint, "seal_draw_factory", "seal_draw_factory", serializeData(A.outRef(bootstrapRef)))
  const factory = pick(bp, "seal_draw_factory.seal_draw_factory.mint")
  const config = { factory: factory.hash, settingsPolicy, settingsName, magic: MAGIC, timing: TEST_TIMING, verifier: verifier.hash }
  bp = applyParam(bp, "seal_draw", "seal_draw", serializeData(A.configData(config)))
  const draw = pick(bp, "seal_draw.seal_draw.mint")
  const script = (v) => ({ ...meshScript(v.compiledCode, v.hash, 0), bytes: v.compiledCode.length / 2 })
  return {
    verifier: { hash: verifier.hash, ...script(verifier), reward: serializeRewardAddress(verifier.hash, true, 0) },
    factory: { hash: factory.hash, ...script(factory) },
    draw: { policy: draw.hash, ...script(draw) },
  }
}

// ---------- Local-only transport ----------
const allowed = new Set([new URL(INDEXER_URL).origin, new URL(YACI_ADMIN_URL).origin])
const localFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
  assert(allowed.has(url.origin), "non-local provider request")
  return localFetch(input, { ...init, redirect: "error" })
}
const provider = new YaciProvider(INDEXER_URL, YACI_ADMIN_URL)
const socket = new WebSocket(OGMIOS_URL)
await new Promise((ok, bad) => {
  socket.onopen = ok
  socket.onerror = () => bad(Error("Ogmios connection failed"))
})
let seq = 0
const rpc = (method, params) =>
  new Promise((ok, bad) => {
    const id = ++seq
    const timeout = setTimeout(() => bad(Error("Ogmios reply missing for " + method)), 25000)
    socket.onmessage = ({ data }) => {
      const response = JSON.parse(data)
      if (response.id !== id) return
      clearTimeout(timeout)
      if (response.error) bad(Error(method + ": " + JSON.stringify(response.error).slice(0, 700)))
      else ok(response.result)
    }
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
  })
const tip = () => provider.get("blocks/latest")
// Ogmios purposes -> the ledger tags Mesh and the builders use.
const PURPOSE = { spend: "spend", mint: "mint", publish: "cert", withdraw: "reward" }

let stage = "identity"
try {
  const genesis = await rpc("queryNetwork/genesisConfiguration", { era: "shelley" })
  const start = Date.parse(genesis.startTime)
  const block = await tip()
  assert.equal(genesis.network, "testnet")
  assert.equal(genesis.networkMagic, MAGIC)
  assert.equal(start % 1000, 0)
  assert.equal(Number(block.time) * 1000 - Number(block.slot) * 1000, start)
  const limits = await rpc("queryLedgerState/protocolParameters", {})
  assert.equal(limits.version.major, 11)
  assert.equal(limits.maxTransactionSize.bytes, 16384)
  evidence.node = { start: genesis.startTime, version: limits.version, maxTxSize: limits.maxTransactionSize.bytes, height: block.height }
  console.log("TEST INSTANCE on isolated Yaci (magic 42)", JSON.stringify(evidence.node), path)
  // The devnet as a network object of the shape abi.mjs NETWORKS uses.
  const net = Object.freeze({ name: "devnet", magic: MAGIC, id: 0, slotOffset: BigInt(start / 1000), addressPrefix: "addr_test1" })
  const network = customNetwork({ name: "devnet", magic: MAGIC, systemStart: start, slotLengthMs: 1000, epochLength: Number(genesis.epochLength) || 600 })
  const builder = new TxBuilder({ provider, network, evaluator: null })
  const now = async () => BigInt((await tip()).time) * 1000n
  const evalTx = async (tx) =>
    (await rpc("evaluateTransaction", { transaction: { cbor: tx } }).catch((e) => { throw evaluationError(e, "evaluateTransaction failed") })).map((r) => ({
      tag: PURPOSE[r.validator.purpose] ?? r.validator.purpose,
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
    const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: MeshWallet.brew() } })
    await wallet.init()
    const address = await wallet.getChangeAddress()
    assert(address.startsWith("addr_test1"))
    const utxos = () => provider.fetchAddressUTxOs(address)
    for (const amount of [5, ada]) {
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

  async function post(label, actor, built, extra = {}) {
    stage = label
    if (!built.signedTx) await built.sign({ signers: actor.wallet })
    const tx = built.signedTx
    const hash = resolveTxHash(tx)
    assert.equal(hash, built.txHash)
    const measured = built.redeemers.length ? await evalTx(tx) : []
    assert.equal(measured.length, built.redeemers.length)
    const row = {
      label,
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
    const problems = [
      row.mem > row.declaredMem && "measured memory above declared",
      row.cpu > row.declaredCpu && "measured steps above declared",
      row.bytes > 16384 && "transaction too large",
      row.declaredMem > PROVISIONAL_UNITS.mem && "declared memory above the project ceiling",
      row.declaredCpu > PROVISIONAL_UNITS.steps && "declared steps above the project ceiling",
      row.phase && row.bytes > GUARD.bytes && "step above the worker byte guard",
      row.phase && row.mem > GUARD.mem && "step above the worker memory guard",
      row.phase && row.cpu > GUARD.cpu && "step above the worker CPU guard",
    ].filter(Boolean)
    assert(problems.length === 0, problems.join("; ") + ": " + JSON.stringify(row))
    log.push(row)
    save() // the hash is recorded before delivery. Never resend on an uncertain retry.
    assert.equal(await provider.submitTx(tx), hash)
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
      const body = Transaction.fromCbor(tx).body()
      const lower = body.validityStartInterval(),
        upper = body.ttl()
      if (lower != null) assert(Number(lower) <= Number(receipt.slot))
      if (upper != null) assert(Number(receipt.slot) < Number(upper))
      for (const o of built.outputs) {
        const actual = observed.find((u) => u.input.outputIndex === o.outputIndex)?.output
        assert.equal(actual?.address, o.address)
        assert.equal(actual.plutusData ?? null, o.datum?.data.content ?? null)
        assert.equal(actual.amount.length, Object.keys(o.value).length)
        for (const [unit, qty] of Object.entries(o.value))
          assert.equal(BigInt(actual.amount.find((x) => x.unit === unit)?.quantity ?? 0), qty)
      }
      Object.assign(row, { slot: receipt.slot, depth, verified: true })
      save()
      console.log(JSON.stringify({ ...row, redeemers: measured.length }))
      for (const u of observed) confirmed.set(refStr(u.input), u)
      return observed
    }
    throw Error("No verified inclusion for " + hash)
  }

  const admin = await account("operator", 150)
  const creator = await account("creator", 60)
  const buyers = [await account("buyer-a", 60), await account("buyer-b", 60)]
  const worker = await account("worker", 120)
  const data = (value) => ({ type: "CBOR", content: serializeData(value) })

  // ---------- Setup: Settings, family, verifier registration, factory, references ----------
  stage = "settings"
  const launch = await launchSettings({ wallet: admin.wallet, network, provider, params: SETTINGS })
  const setting = settingsRefFor(launch.deployment, 0)
  const settingsOuts = await post("settings", admin, launch.built)
  const settingsUtxo = settingsOuts.find(
    (u) => u.output.address === setting.address && u.output.amount.some((v) => v.unit === setting.policyId + setting.tokenName && v.quantity === "1"),
  )
  assert(settingsUtxo, "missing Settings output")
  const settingsDatum = decodeDatum("settings", settingsUtxo.output.plutusData)
  assert.deepEqual(JSON.parse(JSON.stringify(settingsDatum, big)), { pauseNewDraws: false, minSaleMs: "600000", maxSaleMs: "2592000000", minTicketPrice: "7000000" })
  const settings = { mesh: settingsUtxo, ref: settingsUtxo.input, datum: settingsDatum }

  // The verifier has no parameters: register its credential before the
  // bootstrap seed is chosen, so this transaction cannot spend the seed.
  const verifierBp = pick(blueprint, "seal_draw_verifier.seal_draw_verifier.withdraw")
  const verifierOnly = { ...meshScript(verifierBp.compiledCode, verifierBp.hash, 0), reward: serializeRewardAddress(verifierBp.hash, true, 0) }
  stage = "verifier registration"
  const registration = await builder.build(
    [
      certificate.stakeRegistration({
        stake: verifierOnly.reward,
        witness: { plutus: { code: verifierOnly.code, version: "V3" }, redeemer: { data: data(A.C()), exUnits: { mem: 500_000, steps: 200_000_000 } } },
      }),
    ],
    { payer: await admin.payer() },
  )
  await post("verifier-registration", admin, registration)

  const seed = await fund(admin)
  stage = "blueprint"
  const family = applyTestFamily({ bootstrapRef: seed.input, settingsPolicy: setting.policyId, settingsName: setting.tokenName })
  const ctx = {
    network: net, policy: family.draw.policy, factory: family.factory.hash, verifier: family.verifier.hash,
    magic: MAGIC, timing: A.timingOf(TEST_TIMING),
  }
  evidence.contract = {
    note: "test instance: devnet magic and test timing; its hashes differ from every release",
    factory: ctx.factory, policy: ctx.policy, verifier: ctx.verifier, verifierReward: family.verifier.reward,
    scriptBytes: { draw: family.draw.bytes, verifier: family.verifier.bytes, factory: family.factory.bytes },
    settings: refStr(settingsUtxo.input), bootstrap: refStr(seed.input),
  }
  console.log("TEST INSTANCE family", JSON.stringify(evidence.contract))

  stage = "bootstrap"
  const first = await now()
  const bootstrap = await builder.build(
    [
      spend.pubKey({ utxo: seed }),
      mint.plutus({
        script: { code: family.factory.code, version: "V3" },
        policyId: ctx.factory,
        assets: { [A.FACTORY_TOKEN_HEX]: 1n },
        redeemer: { data: data(A.C()), exUnits: { mem: 600_000, steps: 250_000_000 } },
      }),
      output({
        address: family.factory.address,
        value: { lovelace: 3_000_000n, [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n },
        datum: { type: "inline", data: data(A.factoryData({ drawPolicy: ctx.policy })) },
      }),
      validity({ from: Number(first), until: Number(first + P.TX_TTL_MS) }),
    ],
    { payer: await admin.payer() },
  )
  const [factoryUtxo] = await post("bootstrap", admin, bootstrap)
  const factory = classify(factoryUtxo, ctx)
  assert.equal(factory.kind, "factory")

  // One reference script per transaction: together they exceed the size limit.
  const publish = async (label, code, hash, lovelace) => {
    stage = label
    const built = await builder.build([output({ address: admin.address, value: { lovelace }, scriptRef: { code, version: "V3" } })], { payer: await admin.payer() })
    const ref = (await post(label, admin, built)).find((u) => u.output.scriptHash === hash)
    assert(ref?.output.scriptRef, label + " unavailable")
    return ref
  }
  const drawRef = await publish("reference-draw", family.draw.code, ctx.policy, 70_000_000n)
  const verifierRef = await publish("reference-verifier", family.verifier.code, ctx.verifier, 30_000_000n)
  const scripts = { draw: { reference: drawRef }, verifier: { reference: verifierRef } }

  // ---------- Building, sending and exact accounting ----------
  const planBuild = async (plan, actor, payer, rebuild = true) => {
    stage = plan.action
    return buildEvaluated({ meshBuilder: builder, evaluate: evalTx, plan, scripts, net, payer: payer ?? (await actor.payer()), rebuild })
  }
  const atScript = (u) => u.address.script === ctx.policy
  const sum = (xs) => xs.reduce((a, b) => a + BigInt(b), 0n)
  // Lovelace that key wallets put into the draw by this action.
  const funded = (plan) =>
    plan.action === "create" ? A.CREATOR_LOCK
      : plan.action === "order" ? A.orderLovelace(PRICE)
      : plan.action === "begin" ? A.PRESET.verifyDeposit
      : 0n
  const flows = new Map() // drawId -> { in, out }
  const send = async (plan, actor, drawId, extra = {}) => {
    // Per transaction: script value spent + new deposits = script value out + key payouts.
    const scriptIn = sum(plan.spends.filter((s) => atScript(s.utxo)).map((s) => s.utxo.lovelace))
    const scriptOut = sum(plan.outputs.filter(atScript).map((o) => o.lovelace))
    const paid = sum(plan.outputs.filter((o) => o.address.key).map((o) => o.lovelace))
    assert.equal(scriptIn + funded(plan), scriptOut + paid, "lovelace not conserved in " + plan.action)
    const f = flows.get(drawId) ?? { in: 0n, out: 0n }
    f.in += funded(plan)
    f.out += paid
    flows.set(drawId, f)
    const { built } = await planBuild(plan, actor)
    return post(plan.action + (extra.label ? ":" + extra.label : ""), actor, built, extra)
  }
  const live = async (drawId) =>
    drawState(
      (await provider.fetchAddressUTxOs(family.draw.address)).map((u) => {
        // Yaci's address index can add a synthetic dataHash to an inline datum
        // with large integers: use the verified transaction output instead.
        const original = confirmed.get(refStr(u.input))
        assert(original, "no verified transaction output for this live ref")
        assert.equal(original.output.plutusData, u.output.plutusData)
        return classify(original, ctx)
      }),
      drawId,
      ctx.policy,
    )
  const heldReceipt = async (actor, unit) =>
    (await actor.utxos()).find((u) => u.output.amount.some((a) => a.unit === unit && a.quantity === "1"))

  // ---------- Two draws, created back to back ----------
  async function open(label) {
    const nowMs = await now()
    const close = ((nowMs + SALE_MS) / 1000n) * 1000n
    const plan = P.create(ctx, {
      creator: creator.owner, seed: classify(await fund(creator), ctx), factory, settings, nowMs,
      price: PRICE, close, maxIssued: CAP,
    })
    assert.equal(BigInt(plan.terms.price), PRICE)
    await send(plan, creator, plan.drawId, { label })
    return plan
  }
  const d1 = await open("settled")
  const d2 = await open("timeout")
  evidence.draws = Object.fromEntries(
    [["settled", d1], ["timeout", d2]].map(([k, p]) => [k, { id: p.drawId, price: p.terms.price, cap: p.terms.maxIssued, close: p.terms.close, sealEnd: p.terms.sealEnd, refundAt: p.terms.refundAt }]),
  )
  save()

  // Orders and fills: three tickets in the first draw (a, b, a), two in the second (a, b).
  // Each draw's first fill splits node 1: its ticket funds nodes 2 and 3 and
  // pays the worker the 1 ADA split reward. Later fills go to the open leaves.
  const holders = new Map() // receipt name -> actor
  const sold = (s) => s.nodes.reduce((a, u) => a + Number(u.datum.sold), 0)
  async function sell(draw, who) {
    for (const [k, actor] of who.entries()) {
      await send(P.placeOrder(ctx, { terms: draw.terms, owner: actor.owner, holder: actor.owner }), actor, draw.drawId, { label: actor.name })
      const s = await live(draw.drawId)
      assert.equal(s.orders.length, 1)
      const fill = P.fill(ctx, { node: P.fillTarget(s), order: s.orders[0], nowMs: await now(), rewardee: k === 0 ? worker.owner : null })
      if (k === 0) assert.deepEqual(fill.split, [2, 3])
      await send(fill, worker, draw.drawId, k === 0 ? { label: "split" } : {})
      holders.set(fill.receipt, actor)
      assert(await heldReceipt(actor, ctx.policy + fill.receipt), "receipt not delivered")
    }
  }
  await sell(d1, [buyers[0], buyers[1], buyers[0]])
  await sell(d2, [buyers[0], buyers[1]])
  const s1 = await live(d1.drawId), s2 = await live(d2.drawId)
  assert.deepEqual(s1.nodes.map((u) => u.datum.h), [1, 2, 3])
  assert.deepEqual(s2.nodes.map((u) => u.datum.h), [1, 2, 3])
  assert.equal(sold(s1), 3)
  assert.equal(sold(s2), 2)
  /** Merges every node bottom-up, a batch per transaction. */
  async function mergeAll(drawId) {
    for (let s = await live(drawId), ready = P.mergeable(s); ready.length; s = await live(drawId), ready = P.mergeable(s)) {
      await send(P.merge(ctx, { nodes: ready.slice(0, P.BATCH.merge), byH: s.byH, nowMs: await now() }), worker, drawId)
    }
  }

  // ---------- Seal window: a holder contributes; then the transcript is frozen ----------
  console.log("Waiting for close", new Date(Number(d1.terms.close)).toISOString())
  await until(d1.terms.close)
  const sealing = await live(d1.drawId)
  await send(P.contribute(ctx, { node: sealing.node, nonce: randomBytes(32).toString("hex"), nowMs: await now() }), buyers[1], d1.drawId)
  assert.equal(Number((await live(d1.drawId)).node.datum.contributions), 1)
  console.log("Contribution confirmed. Waiting for seal end", new Date(Number(d1.terms.sealEnd)).toISOString())
  await until(d1.terms.sealEnd)
  await mergeAll(d1.drawId)

  // ---------- Verification with a real chiavdf proof ----------
  const frozen = await live(d1.drawId)
  stage = "prove"
  const proveStart = Date.now()
  assert.deepEqual(P.transcriptOf(ctx, frozen.node).total, 3)
  const proof = prove(P.transcriptOf(ctx, frozen.node).root, d1.terms.iterations)
  evidence.proof = { ms: Date.now() - proveStart, iterations: d1.terms.iterations, discHints: proof.hints[1024].length, ellHints: proof.hints[264].length, chunks: proof.chunks.length }
  save()
  const anchor = classify(await fund(worker), ctx)
  await send(P.begin(ctx, { pot: frozen.pot, node: frozen.node, anchor, proof: beginFields(proof), nowMs: await now() }), worker, d1.drawId)
  let progressCount = 0
  for (;;) {
    const s = await live(d1.drawId)
    const [verify] = s.verifies
    const phase = verify.datum.phase
    if (phase.kind === "done") break
    assert(++progressCount <= 96, "verification checkpoint ceiling")
    const nowMs = await now()
    const payer = await worker.payer()
    const stepPlan = (step) => P.progress(ctx, { pot: s.pot, verify, step, next: { ...verify.datum, phase: step.next }, nowMs })
    const fits = async (step) => {
      const r = await planBuild(stepPlan(step), worker, payer, false)
      return r.mem <= GUARD.mem && r.steps <= GUARD.cpu && r.built.tx.length / 2 + 104 <= GUARD.bytes
    }
    const { candidate, evaluations } = await nextStep(proof, phase, fits)
    await send(stepPlan(candidate), worker, d1.drawId, { checkpoint: progressCount, phase: phase.kind, bit: phase.bit, n: candidate.n, evaluations })
  }

  // ---------- Settle, sweep, claim, burn the losing receipts, reclaim ----------
  const done = await live(d1.drawId)
  assert(await now() < d1.terms.refundAt, "verification did not finish inside the settlement window")
  const settle = P.settle(ctx, { pot: done.pot, node: done.node, verify: done.verifies[0], nowMs: await now() })
  await send(settle, worker, d1.drawId)
  const paid = await live(d1.drawId)
  assert.equal(paid.pot.datum.status.kind, "settled")
  assert.equal(Number(paid.pot.datum.status.winner), Number(settle.winner))
  assert.equal(paid.verifies.length, 0, "verification state not burned")
  // The winning ticket is found by walking the frozen tree in pre-order.
  const won = A.locate(Number(settle.winner), new Map(paid.nodes.map((u) => [u.datum.h, u.datum])))
  const winName = A.receiptName(d1.drawId, won.h, won.i)
  const winner = holders.get(winName)
  const prize = A.prizeAt(PRICE, 3, 1)
  assert.equal(prize, A.PRESET.seed + 3n * PRICE - 1_000_000n)
  const claim = await send(P.claim(ctx, { pot: paid.pot, receipt: classify(await heldReceipt(winner, ctx.policy + winName), ctx), byH: paid.byH }), winner, d1.drawId)
  assert(
    claim.some((u) => u.output.address === winner.address && u.output.amount.length === 1 && BigInt(u.output.amount[0].quantity) === A.PRESET.seed),
    "claim did not pay the winner exactly the seed",
  )
  // Sweeps (the worker pays the fees) move every shard's money to the winner.
  let swept = 0n
  for (let s = await live(d1.drawId); s.nodes.length; s = await live(d1.drawId)) {
    const outs = await send(P.sweep(ctx, { pot: s.pot, nodes: s.nodes.slice(0, P.BATCH.sweep) }), worker, d1.drawId)
    swept += outs.filter((u) => u.output.address === winner.address).reduce((a, u) => a + BigInt(u.output.amount[0].quantity), 0n)
  }
  assert.equal(A.PRESET.seed + swept, prize, "winner not paid exactly seed + sold x price - one split reward")
  const claimed = await live(d1.drawId)
  assert.equal(claimed.pot.datum.status.kind, "claimed")
  assert.equal(Number(claimed.pot.datum.closed), 3)
  for (const [name, actor] of holders) {
    if (A.receiptIndex(d1.drawId, name) == null || name === winName) continue
    await send(P.burnLosing(ctx, { pot: claimed.pot, receipt: classify(await heldReceipt(actor, ctx.policy + name), ctx), name }), actor, d1.drawId)
  }
  await send(P.reclaim(ctx, { pot: claimed.pot }), creator, d1.drawId)
  assert(!(await live(d1.drawId)).pot)

  // ---------- Timeout: refunds, merge, count, close to the funders, reclaim ----------
  console.log("Waiting for refunds", new Date(Number(d2.terms.refundAt)).toISOString())
  await until(d2.terms.refundAt)
  for (const [name, actor] of holders) {
    const at = A.receiptIndex(d2.drawId, name)
    if (at == null) continue
    const s = await live(d2.drawId)
    const node = s.byH.get(at.h)
    // The splitting ticket returns its price less the 7 ADA split cost; its
    // two child deposits come back to the same buyer when the children close.
    const due = P.refundOf(node.datum, at.i)
    assert.equal(due, at.h === 1 && at.i === 0 ? PRICE - 7_000_000n : PRICE)
    const refunded = await send(
      P.refund(ctx, { node, pot: s.pot, receipt: classify(await heldReceipt(actor, ctx.policy + name), ctx), name, nowMs: await now() }),
      actor,
      d2.drawId,
    )
    assert(
      refunded.some((u) => u.output.address === actor.address && u.output.amount.length === 1 && BigInt(u.output.amount[0].quantity) === due),
      "refund is not the ticket's due amount",
    )
  }
  await mergeAll(d2.drawId)
  const counting = await live(d2.drawId)
  await send(P.count(ctx, { pot: counting.pot, node: counting.node }), worker, d2.drawId)
  assert.equal(Number((await live(d2.drawId)).pot.datum.nodes), 3)
  let toFunder = 0n
  for (let s = await live(d2.drawId); s.nodes.length; s = await live(d2.drawId)) {
    const outs = await send(P.close(ctx, { pot: s.pot, nodes: P.closable(s).slice(0, P.BATCH.close), nowMs: await now() }), worker, d2.drawId)
    toFunder += outs.filter((u) => u.output.address === buyers[0].address).reduce((a, u) => a + BigInt(u.output.amount[0].quantity), 0n)
  }
  assert.equal(toFunder, 2n * A.PRESET.nodeDeposit, "child deposits not returned to the splitting buyer")
  await send(P.reclaim(ctx, { pot: (await live(d2.drawId)).pot }), creator, d2.drawId)
  assert(!(await live(d2.drawId)).pot)

  // ---------- Whole-draw accounting and evidence ----------
  for (const [id, f] of flows) assert.equal(f.in, f.out, "draw " + id + " kept or lost lovelace")
  for (const holder of buyers) {
    const left = (await holder.utxos()).filter((u) => u.output.amount.some((a) => a.unit.startsWith(ctx.policy)))
    assert.equal(left.length, 0, holder.name + " still holds a draw token")
  }
  assert.equal((await provider.fetchAddressUTxOs(family.draw.address)).length, 0, "value left at the draw address")
  const kinds = {}
  for (const r of log) {
    const k = r.phase ? "progress:" + r.phase : r.label.split(":")[0]
    const m = (kinds[k] ??= { count: 0, maxMem: 0, maxCpu: 0, maxBytes: 0, maxFee: 0 })
    m.count++
    m.maxMem = Math.max(m.maxMem, r.mem)
    m.maxCpu = Math.max(m.maxCpu, r.cpu)
    m.maxBytes = Math.max(m.maxBytes, r.bytes)
    m.maxFee = Math.max(m.maxFee, r.fee)
  }
  evidence.result = {
    transactions: log.length,
    progressCount,
    winner: settle.winner,
    prize,
    flows: Object.fromEntries(flows),
    guard: GUARD,
    ceiling: PROVISIONAL_UNITS,
    byKind: kinds,
    fees: log.reduce((a, b) => a + b.fee, 0),
  }
  evidence.complete = true
  evidence.finished = new Date().toISOString()
  save()
  console.log("PASS SealDraw V3 TEST INSTANCE node replay", JSON.stringify(evidence.result, big))
} catch (e) {
  evidence.stoppedAt = stage
  evidence.error = String(e?.message ?? e).slice(0, 1500)
  save()
  console.error("Stopped at", stage, (e?.message ?? "failure").slice(0, 1200))
  process.exitCode = 1
} finally {
  socket.close()
}
