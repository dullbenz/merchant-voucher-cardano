// A standalone local-only acceptance test. The chain must be an isolated
// Yaci network with magic 42. The applied pilot script keeps its original
// transcript domain (1). This is not a release, wallet bridge or HTTP route.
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
import { applyFamily } from "../../src/steel-draw/chain/apply.mjs"
import * as P from "../../src/steel-draw/chain/plans.mjs"
import * as A from "../../src/steel-draw/chain/abi.mjs"
import { drawState, parseAddress } from "../../src/steel-draw/chain/decode.mjs"
import { slotStartMs } from "../../src/steel-draw/chain/mesh.mjs"
import { prove, beginFields } from "../../src/steel-draw/chain/steps.mjs"
import { nextStep } from "../../src/steel-draw/chain/resume.mjs"
import { buildEvaluated, classify, refStr } from "../../src/steel-draw/adapters/common.mjs"
import { GUARD } from "../../src/steel-draw/worker/worker.mjs"

const { INDEXER_URL, YACI_ADMIN_URL, OGMIOS_URL } = process.env
assert.match(INDEXER_URL ?? "", /^http:\/\/(localhost|127\.0\.0\.1):[0-9]+\/api\/v1\/$/)
assert.match(YACI_ADMIN_URL ?? "", /^http:\/\/(localhost|127\.0\.0\.1):[0-9]+$/)
assert.match(OGMIOS_URL ?? "", /^ws:\/\/(localhost|127\.0\.0\.1):[0-9]+$/)
// Read only the generated interface. Do not start a chain client without it.
let raw
try {
  raw = readFileSync(new URL("../../../blueprint/plutus.json", import.meta.url))
} catch {
  console.error("Run just build-on-chain before the pilot node replay.")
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
const log = []
const confirmed = new Map()
const evidence = {
  revision: sha,
  blueprint: createHash("sha256").update(raw).digest("hex"),
  network: "isolated-yaci",
  magic: 42,
  domain: A.NETWORK.magic,
  iterations: Number(A.PRESET.iterations),
  started: new Date().toISOString(),
  complete: false,
  log,
}
mkdirSync("build", { recursive: true })
const path = "build/steel-draw-node-" + Date.now() + ".json"
const save = () =>
  writeFileSync(
    path,
    JSON.stringify(evidence, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n",
  )
// Refuse HTTP redirection away from the private endpoints for all Mesh calls.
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
      if (response.error) bad(Error(method + ": " + JSON.stringify(response.error).slice(0, 560)))
      else ok(response.result)
    }
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
  })
const tip = () => provider.get("blocks/latest")
let stage = "identity"
try {
  const genesis = await rpc("queryNetwork/genesisConfiguration", { era: "shelley" })
  const start = Date.parse(genesis.startTime)
  const block = await tip()
  assert.equal(genesis.network, "testnet")
  assert.equal(genesis.networkMagic, 42)
  assert.equal(Number(block.time) * 1000 - Number(block.slot) * 1000, start)
  const limits = await rpc("queryLedgerState/protocolParameters", {})
  assert.equal(limits.version.major, 11)
  assert.equal(limits.maxTransactionSize.bytes, 16384)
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
  // The plans use absolute POSIX times. Translate only the validity interval
  // into slots of this fresh local genesis. Never change the terms or deadlines.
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
    return choices.sort(
      (a, b) => Number(b.output.amount[0].quantity) - Number(a.output.amount[0].quantity),
    )[0]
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
    const exceeds =
      row.mem > row.declaredMem ||
      row.cpu > row.declaredCpu ||
      row.bytes > 16384 ||
      row.fee > 2000000 ||
      row.declaredMem > 4950000 ||
      row.declaredCpu > 3000000000 ||
      (row.phase && (row.bytes > GUARD.bytes || row.mem > GUARD.mem || row.cpu > GUARD.cpu))
    assert(!exceeds, "outside budget: " + JSON.stringify(row))
    log.push(row)
    save() // persist original hash before delivery. Never send on an uncertain retry.
    assert.equal(await provider.submitTx(tx), hash)
    for (let i = 0; i < 90; i++) {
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
      console.log(JSON.stringify({ ...row, redeemers: measured.length }))
      for (const u of observed) confirmed.set(refStr(u.input), u)
      return observed
    }
    throw Error("No verified inclusion for " + hash)
  }
  const admin = await account("operator", 120)
  const creator = await account("creator", 30)
  const buyer = await account("buyer", 30)
  const worker = await account("worker", 90)
  stage = "settings"
  const launch = await launchSettings({ wallet: admin.wallet, network, provider })
  const setting = settingsRefFor(launch.deployment, 0)
  const settingsOuts = await post("settings", admin, launch.built)
  const settings = settingsOuts.find(
    (u) =>
      u.output.address === setting.address &&
      u.output.amount.some((v) => v.unit === setting.policyId + setting.tokenName && v.quantity === "1"),
  )
  assert(settings, "missing Settings output")
  const seed = await fund(admin)
  stage = "blueprint"
  const family = applyFamily(blueprint, {
    bootstrapRef: seed.input,
    settingsPolicy: setting.policyId,
    settingsName: setting.tokenName,
    magic: A.NETWORK.magic,
  })
  const ctx = { policy: family.draw.policy, factory: family.factory.hash, magic: A.NETWORK.magic }
  evidence.contract = {
    factory: ctx.factory,
    policy: ctx.policy,
    settings: refStr(settings.input),
    bootstrap: refStr(seed.input),
  }
  // The factory is a one-shot lock. Never expose its deployment as a public manifest.
  const first = await now()
  const state = {
    drawPolicy: ctx.policy,
    preset: 1n,
    remaining: 8n,
    admissionsEnd: first + A.PRESET.admissionsMs,
  }
  const data = (value) => ({ type: "CBOR", content: serializeData(value) })
  stage = "bootstrap"
  const bootstrap = await builder.build(
    [
      spend.pubKey({ utxo: seed }),
      mint.plutus({
        script: { code: family.factory.code, version: "V3" },
        policyId: ctx.factory,
        assets: { [A.FACTORY_TOKEN_HEX]: 1n },
        redeemer: { data: data(A.C()), exUnits: { mem: 600000, steps: 250000000 } },
      }),
      output({
        address: family.factory.address,
        value: { lovelace: 3000000n, [ctx.factory + A.FACTORY_TOKEN_HEX]: 1n },
        datum: { type: "inline", data: data(A.factoryState(state)) },
      }),
      validity({ from: Number(first), until: Number(first + P.TX_TTL_MS) }),
    ],
    { payer: await admin.payer() },
  )
  const [factoryUtxo] = await post("bootstrap", admin, bootstrap)
  const factory = classify(factoryUtxo, ctx)
  assert.equal(factory.kind, "factory")
  stage = "carrier"
  const carrier = await builder.build(
    [
      output({
        address: admin.address,
        value: { lovelace: 70000000n },
        scriptRef: { code: family.draw.code, version: "V3" },
      }),
    ],
    { payer: await admin.payer() },
  )
  const [reference] = await post("carrier", admin, carrier)
  assert.equal(reference.output.scriptHash, ctx.policy)
  assert(reference.output.scriptRef, "reference bytes are unavailable")
  evidence.contract.carrier = refStr(reference.input)
  const scripts = { draw: { reference }, factory: { code: family.factory.code } }
  // Use the shared builder with its standard declared-unit margin for each action.
  const planBuild = async (plan, actor, payer, rebuild = true) => {
    stage = plan.action
    return buildEvaluated({
      meshBuilder,
      evaluate: evalTx,
      plan,
      scripts,
      payer: payer ?? (await actor.payer()),
      rebuild,
    })
  }
  const send = async (plan, actor, extra = {}) => {
    const { built } = await planBuild(plan, actor)
    return post(plan.action, actor, built, extra)
  }
  const created = P.create(ctx, {
    creator: creator.owner,
    seed: classify(await fund(creator), ctx),
    factory,
    settings: { mesh: settings, ref: settings.input },
    nowMs: await now(),
  })
  const { terms, drawId } = created
  evidence.draw = { id: drawId, close: terms.close, sealEnd: terms.sealEnd, refundAt: terms.refundAt }
  const createdOuts = await send(created, creator)
  const nextFactory = classify(createdOuts[2], ctx)
  assert.equal(Number(nextFactory.datum.remaining), 7)
  const live = async () =>
    drawState(
      (await provider.fetchAddressUTxOs(family.draw.address)).map((u) => {
        // Yaci's address index can add an inconsistent synthetic dataHash to
        // an inline datum containing large integers. Discover *live* refs there,
        // then use the transaction output verified against the exact signed body.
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
  const order = P.placeOrder(ctx, { drawId, owner: buyer.owner, holder: buyer.owner })
  const lower = await now()
  order.validity = { fromMs: lower, untilMs: lower + P.TX_TTL_MS }
  await send(order, buyer)
  const sale = await live()
  assert.equal(sale.orders.length, 1)
  const fill = P.fill(ctx, { node: sale.node, order: sale.orders[0], nowMs: await now() })
  await send(fill, worker)
  const receiptUnit = ctx.policy + fill.receipt
  const heldReceipt = async () =>
    (await buyer.utxos()).find((u) =>
      u.output.amount.some((a) => a.unit === receiptUnit && a.quantity === "1"),
    )
  assert(await heldReceipt())
  assert.equal((await live()).node.datum.sold, 1)
  console.log("Receipt verified. Waiting for chain close", new Date(Number(terms.close)).toISOString())
  await until(terms.close)
  const seal = await live()
  await send(
    P.contribute(ctx, { node: seal.node, nonce: randomBytes(32).toString("hex"), nowMs: await now() }),
    buyer,
  )
  assert.equal((await live()).node.datum.contributions, 1)
  console.log(
    "Optional contribution verified. Waiting for seal end",
    new Date(Number(terms.sealEnd)).toISOString(),
  )
  await until(terms.sealEnd)
  await send(P.merge(ctx, { node: (await live()).node, nowMs: await now() }), worker)
  const frozen = await live()
  const proof = prove(P.transcriptOf(ctx, frozen.node))
  const anchor = classify(await fund(worker), ctx)
  await send(
    P.begin(ctx, {
      pot: frozen.pot,
      node: frozen.node,
      anchor,
      proof: beginFields(proof),
      nowMs: await now(),
    }),
    worker,
  )
  let progressCount = 0
  for (;;) {
    const s = await live()
    const [verify] = s.verifies
    const phase = verify.datum.phase
    if (phase.kind === "done") break
    assert(++progressCount <= 40, "verification checkpoint ceiling")
    const nowMs = await now()
    const payer = await worker.payer()
    const stepPlan = (step) =>
      P.progress(ctx, { pot: s.pot, verify, step, next: { ...verify.datum, phase: step.next }, nowMs })
    const fits = async (step) => {
      const r = await planBuild(stepPlan(step), worker, payer, false)
      return r.mem <= GUARD.mem && r.steps <= GUARD.cpu && r.built.tx.length / 2 + 104 <= GUARD.bytes
    }
    const { candidate, evaluations } = await nextStep(proof, phase, fits)
    await send(stepPlan(candidate), worker, {
      checkpoint: progressCount,
      phase: phase.kind,
      bit: phase.bit,
      n: candidate.n,
      evaluations,
    })
  }
  const done = await live()
  assert.equal(done.verifies[0].datum.phase.kind, "done")
  const settle = P.settle(ctx, {
    pot: done.pot,
    node: done.node,
    verify: done.verifies[0],
    nowMs: await now(),
  })
  await send(settle, worker)
  const paid = await live()
  assert.equal(paid.pot.datum.status.winner, 0)
  await send(P.sweep(ctx, { pot: paid.pot, node: paid.node }), worker)
  const swept = await live()
  assert(!swept.node)
  const receipt = await heldReceipt()
  assert(receipt, "the buyer no longer holds the winning receipt")
  const claim = await send(P.claim(ctx, { pot: swept.pot, receipt: classify(receipt, ctx) }), buyer)
  assert.equal(claim[1].output.address, buyer.address)
  assert.equal(claim[1].output.amount.find((a) => a.unit === "lovelace").quantity, "8000000")
  const claimed = await live()
  assert.equal(claimed.pot.datum.status.kind, "claimed")
  await send(P.reclaim(ctx, { pot: claimed.pot }), creator)
  assert(!(await live()).pot)
  assert(!(await buyer.utxos()).some((u) => u.output.amount.some((a) => a.unit === receiptUnit)))
  const exp = log.filter((r) => r.phase === "exp")
  assert(exp.length > 0)
  assert.equal(
    exp.reduce((a, b) => a + b.n, 0),
    265,
  )
  evidence.result = {
    transactions: log.length,
    progressCount,
    expCount: exp.length,
    largestExponentDigits: Math.max(...exp.map((r) => r.n)),
    maxExponentMemory: Math.max(...exp.map((r) => r.mem)),
    maxExponentCpu: Math.max(...exp.map((r) => r.cpu)),
    maxExponentBytes: Math.max(...exp.map((r) => r.bytes)),
    fees: log.reduce((a, b) => a + b.fee, 0),
    prize: "8000000",
    winner: 0,
  }
  evidence.complete = true
  evidence.finished = new Date().toISOString()
  save()
  console.log("PASS isolated signed Steel Draw node replay", JSON.stringify(evidence.result))
} catch (e) {
  evidence.stoppedAt = stage
  save()
  console.error("Stopped at", stage, (e?.message ?? "failure").slice(0, 580))
  process.exitCode = 1
} finally {
  socket.close()
}
