// Local ledger with the actual parameterized script, MeshJS transaction and
// disposable key. Blockfrost transport is simulated. No public-chain access.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MeshWallet, resolveScriptRef, serializeData } from "@meshsdk/core"
import { TransactionUnspentOutput, fromTxUnspentOutput, toTxUnspentOutput, Transaction } from "@meshsdk/core-cst"
import { CardanoInfo, Emulator, Utxo } from "scalus"
import { BLUEPRINT, meshBuilder, ref, T0 } from "../adapters/world.test-helper.mjs"
import * as A from "../chain/abi.mjs"
import { applyFamily } from "../chain/apply.mjs"
import { fromMesh, toBech32 } from "../chain/decode.mjs"
import { PREPROD } from "../service/identity"
import { observer } from "./observe.mjs"
import { eligible, poll, release, releaseDigest } from "./seal-poller.mjs"

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const settings = { policy: "5e".repeat(28), name: "73657474696e6773", address: toBech32({ script: "5e".repeat(28) }) }
const bootstrapRef = ref(99), draw = A.drawIdOf(ref(1))
const creator = { key: "ab".repeat(28), stake: null }
const terms = A.presetTerms(draw, creator, T0)
let manifest: any, code: string, pin: string
beforeAll(() => {
  const family = applyFamily(JSON.parse(readFileSync(BLUEPRINT, "utf8")), {
    bootstrapRef, settingsPolicy: settings.policy, settingsName: settings.name, magic: 1,
  })
  code = family.draw.code
  manifest = {
    schema: "seal-draw/deployment/v1", status: "deployed", testAdaOnly: true,
    id: "seal-draw-preprod-" + family.factory.hash.slice(0,16), network: "preprod", magic: 1, parameters: { bootstrapRef }, settings,
    drawPolicy: family.draw.policy, drawAddress: family.draw.address,
    factoryHash: family.factory.hash, factoryAddress: family.factory.address, factoryScriptCbor: family.factory.code,
    drawReferenceRef: ref(3), bootstrapTx: ref(11).txHash, capabilities: ["contribute"],
  }
  pin = manifest.manifestDigest = releaseDigest(manifest)
}, 30_000)

async function setup() {
  const ctx = release(manifest, pin)
  const ledger = Emulator.create(CardanoInfo.preprod())
  ledger.setTime(Number(T0))
  const dir = mkdtempSync(join(tmpdir(), "sealdraw-seal-test-"))
  dirs.push(dir)
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew() as string[] } })
  await wallet.init()
  const payer = await wallet.getChangeAddress()
  const put = (i: number, address: string, lovelace: number, props = {}, assets = {}) => {
    const amount = Object.entries({ lovelace, ...assets }).map(([unit, q]) => ({ unit, quantity: String(q) }))
    const cbor = toTxUnspentOutput({ input: ref(i), output: { address, amount, ...props } }).toCbor()
    ledger.addUtxo(Utxo.fromCbor(Buffer.from(cbor, "hex")))
  }
  const all = () => ledger.getUtxos().map(u =>
    fromTxUnspentOutput(TransactionUnspentOutput.fromCbor(Buffer.from(u.toCbor()).toString("hex") as any)))
  const acc = A.acc0(1, ctx.policy, draw)
  const n = { sold: 1, refunded: 0, acc, contributions: 0, frozen: null }
  put(1, payer, 25_000_000)
  put(2, payer, 5_000_000)
  put(3, toBech32(creator), 80_000_000, { scriptRef: resolveScriptRef({ code, version: "V3" }) })
  put(4, manifest.drawAddress, 11_000_000, { plutusData: serializeData(A.potData(terms, { kind: "open" }, true)) }, { [ctx.policy + draw]: 1 })
  put(5, manifest.drawAddress, 8_000_000, { plutusData: serializeData(A.nodeData(terms, n)) }, { [ctx.policy + A.nodeName(draw)]: 1 })
  const params = { protocol_major_ver: 11, max_tx_size: 16384, coins_per_utxo_size: 4310 }
  const genesis = { system_start: PREPROD.systemStart, network_magic: 1 }
  const tip = { slot: ledger.getSlot(), time: Number(T0 / 1000n), hash: ref(16).txHash }
  let signed = "", accepted: any, units: any
  const provider = {
    async get(path: string) {
      if (path === "genesis") return genesis
      if (path === "blocks/5500000") return PREPROD.pinnedBlock
      if (path === "epochs/latest/parameters") return params
      if (path === "blocks/latest") return tip
      if (!path.startsWith("addresses/")) throw Error("unexpected request")
      const address = path.split("/")[1]
      return all().filter(u => u.output.address === address).map(u => ({ address, tx_hash: u.input.txHash, u }))
    },
    toUTxO: (r: any) => r.u,
    fetchUTxOs: async (h: string, i: number) => all().filter(u => u.input.txHash === h && u.input.outputIndex === i)
      .map(u => ({ ...u, output: { ...u.output, scriptHash: ctx.policy } })),
    async evaluateTx(tx: string) {
      return ledger.evaluateTx(Buffer.from(tx, "hex")).map(r => {
        units = { mem: Number(r.budget.memory), steps: Number(r.budget.steps) }
        return { tag: r.tag.toUpperCase(), index: r.index, budget: units }
      })
    },
    submitTx: vi.fn(async (tx: string) => {
      signed = tx
      accepted = ledger.submitTx(Buffer.from(tx, "hex"))
      if (!accepted.isSuccess) throw Error("local ledger rejected")
      return accepted.txHash
    }),
  }
  const signer = vi.fn(async () => ({ wallet, builder: meshBuilder() }))
  return { opts: { provider, manifest, pin, signer, dir, submit: true, now: () => Number(T0) },
    ctx, all, tip, genesis, params, acc, signed: () => signed, accepted: () => accepted, units: () => units }
}

describe("optional Preprod pilot seal poller (isolated Scalus ledger)", () => {
  it("authenticates the public release and refuses other networks and unpinned carriers", () => {
    expect(() => release({ ...manifest, magic: 42 }, pin)).toThrow()
    expect(() => release({ ...manifest, status: "not-deployed" }, pin)).toThrow()
    expect(() => release({ ...manifest, testAdaOnly: false }, pin)).toThrow()
    expect(() => release({ ...manifest, drawReferenceRef: ref(11) }, pin)).toThrow(/pin/)
    expect(() => release({ ...manifest, drawAddress: toBech32({ script: "b2".repeat(28) }) }, pin)).toThrow(/address/)
    expect(() => release({ ...manifest, capabilities: [] }, pin)).toThrow(/disabled/)
  })

  it("discovers only the live matched pot and node inside the window, dry by default", async () => {
    const { opts, ctx, all } = await setup()
    const rows = all()
    expect(eligible(rows, ctx, T0 - 1n, T0)).toHaveLength(0)
    expect(eligible(rows, ctx, T0, T0 - 1n)).toHaveLength(0)
    expect(eligible(rows.filter(u => u.input.txHash !== ref(4).txHash), ctx, T0, T0)).toHaveLength(0)
    expect(eligible(rows, ctx, T0, terms.sealEnd - 59_999n)).toHaveLength(0)
    expect(eligible(rows, ctx, terms.sealEnd, terms.sealEnd)).toHaveLength(0)
    expect(await poll({ ...opts, submit: undefined })).toEqual({ status: "dry-run", eligible: [draw] })
    expect(opts.signer).not.toHaveBeenCalled()
    expect(readdirSync(opts.dir)).toEqual([])
  })

  it("discovers through a keyless, read-only observer and checks the pinned carrier", async () => {
    const { opts, all, tip } = await setup()
    const query = async (path: string, body?: any) => {
      if (path === "genesis") return [{networkid:"Testnet", networkmagic:1, slotlength:1, systemstart:PREPROD.systemStart}]
      if (path.startsWith("blocks?")) return [{block_height:5500000, hash:PREPROD.pinnedBlock.hash}]
      if (path.startsWith("epoch_params?")) return [{protocol_major:11, max_tx_size:16384, coins_per_utxo_size:4310}]
      if (path === "tip") return [{era:"Conway", block_height:5500100, abs_slot:tip.slot, hash:tip.hash, block_time:tip.time}]
      if (path === "utxo_info") return [{tx_hash:ref(3).txHash, tx_index:0, is_spent:false, reference_script:{hash:manifest.drawPolicy}}]
      expect(path).toMatch(/^address_utxos.+offset=0$/)
      expect(body._addresses).toEqual([manifest.drawAddress])
      return all().filter(u => u.output.address === manifest.drawAddress).map(({input,output}) => ({
        address:output.address, tx_hash:input.txHash, tx_index:input.outputIndex, is_spent:false,
        value:output.amount.find(a=>a.unit==="lovelace")!.quantity, inline_datum:{bytes:output.plutusData},
        asset_list:output.amount.filter(a=>a.unit!=="lovelace").map(a=>({
          policy_id:a.unit.slice(0,56), asset_name:a.unit.slice(56), quantity:a.quantity,
        })),
      }))
    }
    const provider = observer(manifest, query)
    expect(provider).not.toHaveProperty("submitTx")
    expect(await poll({...opts, provider, submit:false})).toEqual({status:"dry-run", eligible:[draw]})
    const invalid = observer(manifest, (path:string, data:any) =>
      path === "utxo_info" ? [{is_spent:true}] : query(path,data))
    await expect(poll({...opts, provider:invalid, submit:false})).rejects.toThrow(/observation/)
    expect(opts.signer).not.toHaveBeenCalled()
  })

  it("accepts the first-address 404 only with an untouched, matching factory", async () => {
    const { opts } = await setup()
    const get = opts.provider.get
    const factory = (remaining: bigint) => ({
      input: ref(11), output: { address: manifest.factoryAddress,
        amount: [{ unit: "lovelace", quantity: "2000000" }, { unit: manifest.factoryHash + A.FACTORY_TOKEN_HEX, quantity: "1" }],
        plutusData: serializeData(A.factoryState({ drawPolicy:manifest.drawPolicy, preset:1n, remaining, admissionsEnd:T0 + 1_000_000n })),
      },
    })
    let status = 404, u = factory(A.PRESET.maxIssued)
    opts.provider.get = async (path: string) => {
      if (path.startsWith("addresses/" + manifest.drawAddress + "/"))
        throw JSON.stringify({ status, data: { status_code:status, message:"The requested component has not been found." } })
      if (path.startsWith("addresses/" + manifest.factoryAddress + "/"))
        return [{address:manifest.factoryAddress, tx_hash:u.input.txHash, u}]
      return get(path)
    }
    expect(await poll({ ...opts, submit:false })).toEqual({status:"dry-run", eligible:[]})
    status = 503
    await expect(poll(opts)).rejects.toThrow(/address-scan-failed/)
    status = 404
    u = factory(A.PRESET.maxIssued-1n)
    await expect(poll(opts)).rejects.toThrow(/address-scan-failed/)
    u = { ...factory(A.PRESET.maxIssued), input:ref(12) }
    await expect(poll(opts)).rejects.toThrow(/address-scan-failed/)
    expect(opts.signer).not.toHaveBeenCalled()
  })

  it("rejects a stale tip, wrong network or unexpected limits before loading any signer", async () => {
    const { opts, genesis, params } = await setup()
    await expect(poll({ ...opts, now: () => Number(T0) + 91000 })).rejects.toThrow(/tip/)
    genesis.network_magic = 2
    await expect(poll(opts)).rejects.toThrow(/network/)
    genesis.network_magic = 1
    params.max_tx_size = 17000
    await expect(poll(opts)).rejects.toThrow(/limits/)
    expect(opts.signer).not.toHaveBeenCalled()
  })

  it("refuses a frozen node, a malformed datum or a different pot", async () => {
    const { ctx, all, acc } = await setup()
    const rows = all()
    const node = rows.find(u => u.input.txHash === ref(5).txHash)!
    node.output.plutusData = serializeData(A.nodeData(terms, {
      sold: 1, refunded: 0, contributions: 0, acc, frozen: A.nodeDigest(acc, 1, 0),
    }))
    expect(eligible(rows, ctx, T0, T0)).toHaveLength(0)
    node.output.plutusData = "00"
    expect(eligible(rows, ctx, T0, T0)).toHaveLength(0)
    const changed = all()
    const pot = changed.find(u => u.input.txHash === ref(4).txHash)!
    pot.output.plutusData = serializeData(A.potData({ ...terms, creator: { key: "c1".repeat(28) } }, { kind: "open" }, true))
    expect(eligible(changed, ctx, T0, T0)).toHaveLength(0)
  })

  it("rejects excessive fees or collateral and refuses more than one spend evaluation", async () => {
    for (const [field, value, error] of [
      ["fee", 1_500_001n, /fee-or-change/], ["collateral", { total: 2_250_001n }, /unsafe-collateral/],
    ] as const) {
      const { opts } = await setup()
      const { wallet, builder } = await opts.signer()
      const build = builder.build.bind(builder)
      const signer = async () => ({ wallet, builder: {
        build: async (...args: any[]) => ({ ...await build(...args), [field]: value }),
      } })
      await expect(poll({ ...opts, signer })).rejects.toThrow(error)
      expect(opts.provider.submitTx).not.toHaveBeenCalled()
    }
    const { opts } = await setup()
    const evaluate = opts.provider.evaluateTx
    opts.provider.evaluateTx = async tx => [...await evaluate(tx), ...await evaluate(tx)]
    await expect(poll(opts)).rejects.toThrow(/wrong-redeemers/)
    expect(opts.provider.submitTx).not.toHaveBeenCalled()
  }, 30_000)

  it("evaluates, signs and applies a contribution at close and changes the frozen transcript", async () => {
    const { opts, all, ctx, acc, signed, accepted, units } = await setup()
    const result = await poll(opts)
    expect(accepted()?.isSuccess, accepted()?.error?.slice(0, 250)).toBe(true)
    expect(result.status).toBe("submitted")
    const body = Transaction.fromCbor(signed() as any).body()
    expect(BigInt(body.validityStartInterval()!)).toBe(BigInt(opts.now() / 1000) - 1655683200n)
    expect(BigInt(body.ttl()!)).toBe(BigInt(body.validityStartInterval()!) + 180n)
    const node = all().map(u => fromMesh(u, ctx)).find(u => u.kind === "node")!
    expect(node.datum.contributions).toBe(1)
    expect(node.datum.acc).not.toBe(acc)
    const root = (a: string, k: number) => A.transcriptRoot(1, ctx.policy, draw, A.nodeDigest(a, 1, k), 1)
    expect(root(node.datum.acc, 1)).not.toBe(root(acc, 0))
    expect(await poll(opts)).toMatchObject({ status: "reserved" })
    expect(opts.provider.submitTx).toHaveBeenCalledTimes(1)
    expect(opts.signer).toHaveBeenCalledTimes(1)
    console.log("Scalus seal", units(), result.bytes, "signed bytes", result.fee, "lovelace")
  }, 30_000)

  it("reserves before lost acknowledgement and never retries the logical contribution", async () => {
    const { opts } = await setup()
    opts.provider.submitTx.mockImplementation(async () => { throw Error("lost acknowledgement") })
    const first = await poll(opts)
    expect(first.status).toBe("uncertain")
    expect(readFileSync(join(opts.dir, readdirSync(opts.dir)[0]), "utf8")).toBe(first.hash)
    expect(await poll({ ...opts })).toMatchObject({ status: "reserved", pending: [{ draw, hash: first.hash }] })
    expect(opts.provider.submitTx).toHaveBeenCalledTimes(1)
  }, 30_000)

  it("does not reserve or submit when another participant advances the node during evaluation", async () => {
    const { opts } = await setup()
    const get = opts.provider.get
    let scans = 0
    opts.provider.get = async (path: string) => {
      const rows = await get(path)
      if (!path.startsWith("addresses/" + manifest.drawAddress) || ++scans === 1) return rows
      return []
    }
    await expect(poll(opts)).rejects.toThrow(/changed/)
    expect(readdirSync(opts.dir)).toEqual([])
    expect(opts.provider.submitTx).not.toHaveBeenCalled()
  }, 30_000)
})
