// Signed, isolated test ledger. No RPC or live wallets.
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWorker } from "../worker/worker.mjs"
import { createChainReader } from "../adapters/chain-reader.mjs"
import { pin } from "../adapters/wire.mjs"
import { poll } from "../worker/seal-poller.mjs"
import { PREPROD } from "../service/identity"
import { describe, expect, it } from "vitest"
import { CardanoInfo, Emulator, Utxo } from "scalus"
import { MeshWallet, serializeData, resolveTxHash } from "@meshsdk/core"
import { TransactionUnspentOutput, fromTxUnspentOutput, toTxUnspentOutput } from "@meshsdk/core-cst"
import { BLUEPRINT, meshBuilder, ref, T0 } from "../adapters/world.test-helper.mjs"
import { buildPilotBootstrap } from "./pilot-bootstrap.mjs"
import { fromMesh, parseAddress, toBech32 } from "./decode.mjs"
import { buildEvaluated, classify } from "../adapters/common.mjs"
import * as A from "./abi.mjs"
import * as P from "./plans.mjs"
import { checkManifest } from "./manifest.mjs"

// Only the opt-in measurement command requests local unsigned fixtures.
const captures = process.env.SEALDRAW_CAPTURE_DIR
async function deployLocally(mode?: "refund" | "settle") {
  const ledger = Emulator.create(CardanoInfo.preprod())
  ledger.setTime(captures && mode ? (Math.floor(Date.now()/1000) - 1080) * 1000 : Number(T0))
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew() as string[] } })
  await wallet.init()
  const address = await wallet.getChangeAddress()
  const referenceAddress = toBech32({ key: "ea".repeat(28) })
  const settings = { policy: "5e".repeat(28), name: "73657474696e6773", address: toBech32({ script: "5e".repeat(28) }) }
  const add = (u: any) => {
    ledger.addUtxo(Utxo.fromCbor(Buffer.from(toTxUnspentOutput(u).toCbor(), "hex")))
    return u
  }
  const fund = (i: number, coin: number) => add({ input: ref(i), output: {
    address, amount: [{ unit: "lovelace", quantity: String(coin) }],
  } })
  const settingsUtxo = add({ input: ref(8), output: { address: settings.address,
    amount: [{ unit: "lovelace", quantity: "5000000" }, { unit: settings.policy + settings.name, quantity: "1" }],
    plutusData: serializeData(A.C(A.C(A.C(A.bool(false), 60000n, 2592000000n, 2000000n)), A.none, A.none)),
  } })
  const all = () => ledger.getUtxos().map(u =>
    fromTxUnspentOutput(TransactionUnspentOutput.fromCbor(Buffer.from(u.toCbor()).toString("hex") as any)))
  const builder = meshBuilder()
  const evaluate = async (tx: string) => ledger.evaluateTx(Buffer.from(tx, "hex")).map(r => ({
    tag: r.tag.toLowerCase(), index: r.index, mem: Number(r.budget.memory), steps: Number(r.budget.steps),
  }))
  const record = captures && mode
    ? (await import("../measure/record.mjs")).recorder(captures, mode, all, evaluate)
    : undefined
  const submit = async (b: any, signer = wallet, action?: string) => {
    const save = action && record ? await record(b.tx) : undefined
    await b.sign({ signers: signer })
    const result = ledger.submitTx(Buffer.from(b.signedTx, "hex"))
    if (!result.isSuccess) throw Error(result.errorRule + ": " + result.error?.slice(0,250))
    expect(result.txHash).toBe(b.txHash)
    ledger.tick(3)
    save?.(action, b.signedTx.length / 2)
    return { bytes: b.signedTx.length / 2, fee: String(b.fee) }
  }
  const opts = { blueprint: JSON.parse(readFileSync(BLUEPRINT, "utf8")), network: "preprod", magic: 1,
    testAdaOnly: true, bootstrap: fund(1, 12_000_000), referenceFunds: fund(2, 90_000_000), collateral: fund(3, 5_000_000),
    referenceAddress, settings, slot: ledger.getSlot(), builder, evaluate }
  const { admission, carrier, candidate, state, measured } = await buildPilotBootstrap(opts)
  expect(() => checkManifest(candidate)).toThrow(/not deployed/)
  const referenceMetrics = await submit(carrier)
  const factoryMetrics = await submit(admission, wallet, "factory")
  const m = candidate
  const ctx = P.context(m)
  const reference = all().find(u => u.input.txHash === m.drawReferenceRef.txHash && u.input.outputIndex === 0)!
  const factory = all().map(u => classify(u, ctx)).find(u => u.kind === "factory")!
  expect(factory.datum).toMatchObject({ ...state, preset: BigInt(state.preset) })
  expect(reference.output.address).toBe(referenceAddress)
  expect(reference.output.scriptRef).toBeTruthy()
  const scripts = { draw: { reference }, factory: { code: m.factoryScriptCbor } }
  const seed = classify(fund(4, 200_000_000), ctx)
  const creator = parseAddress(address)
  const c = P.create(ctx, { creator, seed, factory, settings: { ref: settingsUtxo.input, mesh: settingsUtxo },
    nowMs: BigInt(ledger.getTime()) })
  const payer = () => ({ changeAddress: address, utxos: all().filter(u => u.output.address === address) })
  const result = await buildEvaluated({ plan: c, scripts, payer: payer(), meshBuilder: builder, evaluate })
  const createMetrics = await submit(result.built, wallet, "create")
  expect(all().map(u => fromMesh(u, ctx)).find(u => u.kind === "factory")!.datum.remaining).toBe(7n)
  console.log("Scalus pilot", { referenceMetrics, factoryMetrics, measured, createMetrics })
  return { opts, ctx, all, scripts, wallet, creator, ledger, evaluate, submit, payer, c, m, builder, add, record }
}

describe("SealDraw launch (isolated, no Preprod writes)", () => {
  it("publishes the applied reference, bootstraps the factory and admits a draw with Settings", async () => {
    const { opts } = await deployLocally()
    await expect(buildPilotBootstrap({ ...opts, network: "mainnet" })).rejects.toThrow(/Preprod/)
    await expect(buildPilotBootstrap({ ...opts, magic: 42 })).rejects.toThrow(/Preprod/)
    await expect(buildPilotBootstrap({ ...opts, testAdaOnly: false })).rejects.toThrow(/Preprod/)
    await expect(buildPilotBootstrap({ ...opts, referenceFunds: opts.bootstrap })).rejects.toThrow(/distinct/)
    await expect(buildPilotBootstrap({ ...opts, referenceAddress: opts.bootstrap.output.address })).rejects.toThrow(/separate/)
  }, 30_000)
})

// A full isolated replay with real ledger evaluation, inclusion and transaction signing.
async function replayPilot(mode: "refund" | "settle") {
  const w = await deployLocally(mode)
  const { ctx, all, scripts, ledger, evaluate, submit, m, builder, c } = w
  const id = c.drawId, now = () => ledger.getTime()
  const tip = () => ({ time: now() / 1000, slot: ledger.getSlot(), height: ledger.getSlot(), hash: ref(ledger.getSlot()).txHash })
  const journal = mkdtempSync(join(tmpdir(), "sealdraw-pilot-ledger-"))
  try {
    const actors = await Promise.all([10,20,30,40].map(async base => {
      const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew() as string[] } })
      await wallet.init()
      const address = await wallet.getChangeAddress()
      for (const [i, value] of [120_000_000, 5_000_000].entries())
        w.add({ input: ref(base+i), output: { address, amount: [{ unit: "lovelace", quantity: String(value) }] } })
      const utxos = () => all().filter(u => u.output.address === address && u.output.amount.length === 1)
      return { wallet, address, key: parseAddress(address), utxos }
    }))
    const [alice,bob,operator,contributor] = actors
    const manifest = { ...m, status: "deployed", id: "seal-draw-preprod-" + m.factoryHash.slice(0,16), capabilities: ["contribute"], manifestDigest: "" }
    manifest.manifestDigest = pin(manifest)
    const records = new Map()
    function remember(hash: string, block: any) {
      const outputs = all().filter(u => u.input.txHash === hash).map(u => ({
        address: u.output.address, output_index: u.input.outputIndex, amount: u.output.amount, inline_datum: u.output.plutusData,
      }))
      records.set(hash, { block: block.hash, block_height: block.height, slot: block.slot, valid_contract: true, outputs })
    }
    let pollBody = ""
    let checkpoint: ((job: string, bytes: number) => void) | undefined
    const provider = {
      async fetchAddressUTxOs(a: string) { return all().filter(u => u.output.address === a) },
      async fetchUTxOs(h: string, i: number) {
        return all().filter(u => u.input.txHash === h && u.input.outputIndex === i)
          .map(u => ({ ...u, output: { ...u.output, scriptHash: u.output.scriptRef ? ctx.policy : undefined } }))
      },
      async get(path: string) {
        if (path === "genesis") return { system_start: PREPROD.systemStart, network_magic: 1 }
        if (path === "blocks/5500000") return PREPROD.pinnedBlock
        if (path === "epochs/latest/parameters") return { protocol_major_ver: 11, max_tx_size: 16384, coins_per_utxo_size: 4310 }
        if (path === "blocks/latest") return tip()
        if (path.startsWith("txs/")) return records.get(path.split("/")[1])
        if (!path.startsWith("addresses/")) throw Error("unexpected request")
        const address = path.split("/")[1]
        return all().filter(u => u.output.address === address).map(u => ({ address, tx_hash: u.input.txHash, u }))
      },
      toUTxO: (r: any) => r.u,
      evaluateTx: async (tx: string) => {
        if (w.record) pollBody = tx
        return (await evaluate(tx)).map(r => ({
          tag: r.tag.toUpperCase(), index: r.index, budget: { mem:r.mem, steps:r.steps },
        }))
      },
      submitTx: async (tx: string) => {
        if (w.record) {
          expect(resolveTxHash(pollBody)).toBe(resolveTxHash(tx))
          const save = await w.record(pollBody)
          save("poll", tx.length / 2)
        }
        const result = ledger.submitTx(Buffer.from(tx, "hex"))
        if (!result.isSuccess) throw Error(result.errorRule)
        remember(result.txHash, tip())
        ledger.tick(3)
        return result.txHash
      },
    }
    const reader = createChainReader({ provider, manifest, clock: { nowMs: now } })
    const txs: Array<{ bytes: number; fee: string; job?: string; mem?: number; steps?: number }> = []
    const execute = async (built: any) => {
      const block = tip()
      checkpoint = await w.record?.(built.tx)
      const metrics = await submit(built, operator.wallet)
      remember(built.txHash, block)
      txs.push(metrics)
      return built.txHash
    }
    const worker = () => createWorker({ reader, meshBuilder: builder, evaluate, wallet: operator, execute })
    let wk = worker()
    const advance = async () => {
      const step = await wk.runStep(id, now())
      if (step.status !== "submitted") throw Error(step.job + " " + step.reason)
      const last = txs.at(-1)
      checkpoint?.(step.job, last!.bytes)
      Object.assign(last, { job:step.job, ...step.units })
      expect((await wk.runStep(id,now())).job).toBe("confirmed")
      return step.job
    }
    const act = async (plan: any, actor: any) => {
      const payer = { changeAddress: actor.address, utxos: actor.utxos() }
      const r = await buildEvaluated({ plan, scripts, payer, meshBuilder: builder, evaluate })
      const metrics = await submit(r.built, actor.wallet, plan.action === "order" ? undefined : plan.action)
      return { metrics, hash: r.built.txHash }
    }
    for (const actor of [alice,bob]) {
      await act(P.placeOrder(ctx,{ drawId:id, owner:actor.key, holder:actor.key }), actor)
      expect(await advance()).toBe("fill")
    }
    const state = () => reader.drawState(id)
    const receipt = (i: number) => all().map(u => classify(u,ctx)).find(u => u.assets[ctx.policy+A.receiptName(id,i)] === 1n)
    const checkPayment = (hash:string, address:string, amount:bigint) => {
      expect(all().some(u => u.input.txHash === hash && u.output.address === address && u.output.amount.length === 1 &&
        u.output.amount[0].quantity === String(amount))).toBe(true)
    }
    if (mode === "refund") {
      ledger.setTime(Number(c.terms.refundAt))
      for (const [i,actor] of [alice,bob].entries()) {
        const r = await act(P.refund(ctx,{...await state(),receipt:receipt(i),name:A.receiptName(id,i),nowMs:now()}),actor)
        checkPayment(r.hash,actor.address,A.PRESET.price)
      }
      expect(await advance()).toBe("close")
      expect((await state()).pot.datum.nodeLive).toBe(false)
      console.log("Scalus verified two 5 tADA refunds and close")
      return
    }
    ledger.setTime(Number(c.terms.close))
    const before = (await state()).node.datum.acc
    const app = await poll({provider,manifest,pin:manifest.manifestDigest,now,dir:journal,
      signer:async()=>({wallet:contributor.wallet,builder}),submit:true})
    expect(app.status).toBe("submitted")
    const n = (await state()).node.datum
    expect(n.acc).not.toBe(before)
    expect(n.contributions).toBe(1)
    ledger.setTime(Number(c.terms.sealEnd))
    expect(await advance()).toBe("merge")
    const frozen = (await state()).node
    expect(frozen.datum.frozen).toBe(A.nodeDigest(n.acc,2,1))
    txs.length = 0
    expect(await advance()).toBe("begin")
    expect((await state()).verifies[0].datum.root).toBe(P.transcriptOf(ctx,frozen))
    while (txs.length <= 48) {
      const job = await advance()
      if (job === "settle") break
      expect(job).toBe("progress")
      if (txs.length === 3) wk = worker()
    }
    const settled = txs.length
    expect(txs.at(-1)?.job).toBe("settle")
    expect(await advance()).toBe("sweep")
    const pot = (await state()).pot, index = pot.datum.status.winner
    const winner = [alice,bob][index]
    const claimed = await act(P.claim(ctx,{pot,receipt:receipt(index)}),winner)
    checkPayment(claimed.hash,winner.address,A.prizeAt(2))
    expect((await state()).pot.datum.status.kind).toBe("claimed")
    const steps = txs.filter(x=>x.job==="progress")
    console.log("Scalus verified 13 tADA claim", { checkpoints:steps.length, settled, payout:txs.length+1,
      peakMem:Math.max(...steps.map(x=>x.mem! )),peakSteps:Math.max(...steps.map(x=>x.steps! )),
      maxSignedBytes:Math.max(...steps.map(x=>x.bytes)) })
    expect(txs.length + 1).toBeLessThanOrEqual(50)
  } finally { rmSync(journal,{recursive:true,force:true}) }
}

it("pays two ticket owners on timeout", () => replayPilot("refund"), 60_000)
it("pays the receipt owner after a poll, restart and verified proof", () => replayPilot("settle"), 240_000)
