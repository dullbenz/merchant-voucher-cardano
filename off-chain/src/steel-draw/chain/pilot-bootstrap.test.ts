// Signed, isolated test ledger. No RPC or live wallets.
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { CardanoInfo, Emulator, Utxo } from "scalus"
import { MeshWallet, serializeData } from "@meshsdk/core"
import { TransactionUnspentOutput, fromTxUnspentOutput, toTxUnspentOutput } from "@meshsdk/core-cst"
import { BLUEPRINT, meshBuilder, ref, T0 } from "../adapters/world.test-helper.mjs"
import { buildPilotBootstrap } from "./pilot-bootstrap.mjs"
import { fromMesh, parseAddress, toBech32 } from "./decode.mjs"
import { buildEvaluated, classify } from "../adapters/common.mjs"
import * as A from "./abi.mjs"
import * as P from "./plans.mjs"
import { checkManifest } from "./manifest.mjs"

export async function deployLocally() {
  const ledger = Emulator.create(CardanoInfo.preprod())
  ledger.setTime(Number(T0))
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
  const submit = async (b: any) => {
    await b.sign({ signers: wallet })
    const result = ledger.submitTx(Buffer.from(b.signedTx, "hex"))
    if (!result.isSuccess) throw Error(result.errorRule + ": " + result.error?.slice(0,250))
    expect(result.txHash).toBe(b.txHash)
    ledger.tick(3)
    return { bytes: b.signedTx.length / 2, fee: String(b.fee) }
  }
  const opts = { blueprint: JSON.parse(readFileSync(BLUEPRINT, "utf8")), network: "preprod", magic: 1,
    testAdaOnly: true, bootstrap: fund(1, 12_000_000), referenceFunds: fund(2, 90_000_000), collateral: fund(3, 5_000_000),
    referenceAddress, settings, slot: ledger.getSlot(), builder, evaluate }
  const { admission, carrier, candidate, state, measured } = await buildPilotBootstrap(opts)
  expect(() => checkManifest(candidate)).toThrow(/not deployed/)
  const referenceMetrics = await submit(carrier)
  const factoryMetrics = await submit(admission)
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
  const createMetrics = await submit(result.built)
  expect(all().map(u => fromMesh(u, ctx)).find(u => u.kind === "factory")!.datum.remaining).toBe(7n)
  console.log("Scalus pilot", { referenceMetrics, factoryMetrics, measured, createMetrics })
  return { opts, ctx, all, scripts, wallet, creator, ledger, evaluate, submit, payer, c, m, builder }
}

describe("Steel Draw launch (isolated, no Preprod writes)", () => {
  it("publishes the applied reference, bootstraps the factory and admits a draw with Settings", async () => {
    const { opts } = await deployLocally()
    await expect(buildPilotBootstrap({ ...opts, network: "mainnet" })).rejects.toThrow(/Preprod/)
    await expect(buildPilotBootstrap({ ...opts, magic: 42 })).rejects.toThrow(/Preprod/)
    await expect(buildPilotBootstrap({ ...opts, testAdaOnly: false })).rejects.toThrow(/Preprod/)
    await expect(buildPilotBootstrap({ ...opts, referenceFunds: opts.bootstrap })).rejects.toThrow(/distinct/)
    await expect(buildPilotBootstrap({ ...opts, referenceAddress: opts.bootstrap.output.address })).rejects.toThrow(/separate/)
  }, 30_000)
})
