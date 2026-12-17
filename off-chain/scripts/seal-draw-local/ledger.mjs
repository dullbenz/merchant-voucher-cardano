// Isolated V3 test ledger on preprod parameters. No RPC transport, persisted
// keys or public provider. The release is applied from the real blueprint
// with production amounts and seal/refund timing; only the VDF iteration
// count is small so the proof runs in the test.
import { generateKeyPairSync, sign, createHash } from "node:crypto"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { CardanoInfo, Emulator, Utxo } from "scalus"
import {
  blake2b,
  TransactionUnspentOutput,
  fromTxUnspentOutput,
  toTxUnspentOutput,
  Transaction,
  resolveTxHash,
} from "@meshsdk/core-cst"
import {
  serializeData,
  resolveScriptRef,
  addWitnesses,
  TxBuilder,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
} from "@meshsdk/core"
import { pin } from "../../src/seal-draw/adapters/wire.mjs"
import { fromMesh, toBech32 } from "../../src/seal-draw/chain/decode.mjs"
import { applyFamily } from "../../src/seal-draw/chain/apply.mjs"
import * as A from "../../src/seal-draw/chain/abi.mjs"
import { RELEASE_TITLES } from "../../src/seal-draw/chain/plans.mjs"
import { IDENTITIES } from "../../src/seal-draw/host/connect.mjs"
import { refStr, ScriptRejected } from "../../src/seal-draw/adapters/common.mjs"

const unhex = (s) => Buffer.from(s, "hex")
const hex = (b) => Buffer.from(b).toString("hex")
const digest = (x) => createHash("sha256").update(String(x)).digest("hex")
const ref = (n) => ({ txHash: n.toString(16).padStart(64, "0"), outputIndex: 0 })
const asLedger = (u) => Utxo.fromCbor(unhex(toTxUnspentOutput(u).toCbor()))
const NET = A.networkOf("preprod")
const PREPROD = IDENTITIES.preprod
/** Release timing: production seal and refund windows, a short proof. */
// W = 1,024 s at 1 squaring/s: draws longer than W have T = 1024.
export const TEST_TIMING = Object.freeze({ sealMs: "1024000", settleMs: "21600000", rate: "1" })
const b32 = (a) => toBech32(a, NET)
const asMesh = (u) => fromTxUnspentOutput(TransactionUnspentOutput.fromCbor(hex(u.toCbor())))
export function signer() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")
  const key = blake2b.hash(pub, 28)
  return {
    key,
    sign: (bodyHash) =>
      "a10081825820" + pub + "5840" + sign(null, unhex(bodyHash), privateKey).toString("hex"),
  }
}
export function ledgerFor(key, buyerKey) {
  const actor = b32({ key }),
    worker = signer(),
    workerAddress = b32(worker)
  const buyer = b32({ key: buyerKey })
  const blueprint = JSON.parse(
    readFileSync(new URL("../../../blueprint/plutus.json", import.meta.url), "utf8"),
  )
  const settings = {
    policy: "5e".repeat(28),
    name: "73657474696e6773",
    address: b32({ script: "5e".repeat(28) }),
  }
  const family = applyFamily(blueprint, {
    bootstrapRef: ref(99),
    settingsPolicy: settings.policy,
    settingsName: settings.name,
    network: "preprod",
    timing: TEST_TIMING,
  })
  // The verifier runs as a zero withdrawal: its script credential is registered.
  const ledger = Emulator.create(CardanoInfo.preprod(), {
    stakeRegistrations: [{ credentialType: "script", credentialHash: family.verifier.hash, rewards: 0n }],
  })
  const start = Math.floor(Date.now() / 1000) * 1000
  ledger.setTime(start)
  const clock = { nowMs: () => ledger.getTime() }
  const manifest = {
    id: "sealdraw-preprod-" + family.factory.hash.slice(0, 16),
    network: "preprod",
    magic: NET.magic,
    manifestDigest: "00".repeat(32),
    timing: TEST_TIMING,
    release: { blueprintTitles: RELEASE_TITLES },
    drawPolicy: family.draw.policy,
    factoryHash: family.factory.hash,
    verifierHash: family.verifier.hash,
    drawReferenceRef: refStr(ref(3)),
    verifierReferenceRef: refStr(ref(12)),
    settings,
    capabilities: [
      "create",
      "order",
      "fill",
      "cancel",
      "contribute",
      "claim",
      "refund",
      "close",
      "reclaim",
      "burnLosing",
    ],
  }
  manifest.manifestDigest = pin(manifest)
  const put = (i, address, coin, tokens = {}, data, scriptRef) => {
    const amount = Object.entries({ lovelace: coin, ...tokens }).map(([unit, q]) => ({
      unit,
      quantity: String(q),
    }))
    ledger.addUtxo(
      asLedger({
        input: ref(i),
        output: {
          address,
          amount,
          ...(data && { plutusData: serializeData(data) }),
          ...(scriptRef && { scriptRef }),
        },
      }),
    )
  }
  put(1, actor, 500000000)
  put(2, actor, 5000000)
  put(3, b32({ key: "aa".repeat(28) }), 70000000, {}, null, resolveScriptRef({ code: family.draw.code, version: "V3" }))
  put(12, b32({ key: "aa".repeat(28) }), 40000000, {}, null, resolveScriptRef({ code: family.verifier.code, version: "V3" }))
  put(4, workerAddress, 500000000)
  put(5, workerAddress, 5000000)
  put(6, actor, 50000000)
  put(10, buyer, 200000000)
  put(11, buyer, 5000000)
  // The factory is minted once at setup and only ever referenced by Create.
  put(
    7,
    family.factory.address,
    2000000,
    { [family.factory.hash + A.FACTORY_TOKEN_HEX]: 1 },
    A.factoryData({ drawPolicy: manifest.drawPolicy }),
  )
  // Settings: not paused, the preset's sale bounds and minimum price.
  put(
    8,
    settings.address,
    5000000,
    { [settings.policy + settings.name]: 1 },
    A.C(A.C(A.C(A.bool(false), 600000n, 2592000000n, 1000000n)), A.none, A.none),
  )
  const all = () => ledger.getUtxos().map(asMesh)
  const records = new Map(),
    history = new Map(),
    spent = new Map()
  const index = () => {
    for (const u of all()) history.set(refStr(u.input), u)
  }
  index()
  let height = 5500001
  const advance = (seconds) => {
    ledger.tick(seconds)
    height += seconds
  }
  const tip = () => ({ slot: ledger.getSlot(), height, hash: digest(height) })
  const summaries = new Map()
  const provider = {
    async drawHistory(id) {
      return summaries.get(id) ?? { complete: true, contributions: [], checkpoints: 0 }
    },
    async fetchAddressUTxOs(address) {
      return all().filter((x) => x.output.address === address)
    },
    async fetchUTxOs(h, i) {
      return all().filter((x) => x.input.txHash === h && (i === undefined || x.input.outputIndex === i))
    },
    async get(path) {
      if (path === "genesis") return { network_magic: 1, system_start: PREPROD.systemStart }
      if (path === "blocks/" + PREPROD.block.height) return PREPROD.block
      if (path === "blocks/latest") return tip()
      if (path.startsWith("blocks/")) {
        const height = Number(path.slice(7))
        const rec = [...records.values()].find((r) => r.block_height === height)
        return rec ? { height, hash: rec.block, slot: rec.slot } : null
      }
      const [, h, which] = path.split("/")
      if (!/^txs\/[0-9a-f]{64}(\/utxos)?$/.test(path)) throw Error("Unrecognized local ledger query")
      if (!which) return records.get(h) ?? null
      return {
        outputs: [...history.values()]
          .filter((u) => u.input.txHash === h)
          .map((u) => ({
            ...u.output,
            inline_datum: u.output.plutusData,
            output_index: u.input.outputIndex,
            consumed_by_tx: spent.get(refStr(u.input)) ?? null,
          })),
      }
    },
  }
  const meshBuilder = new TxBuilder({
    network: "preprod",
    params: DEFAULT_PROTOCOL_PARAMETERS,
    costModels: [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST],
    evaluator: null,
  })
  const evaluate = async (tx, extra = []) => {
    try {
      const held = new Set(ledger.getUtxos().map((u) => u.txHash + "#" + u.outputIndex))
      const more = extra.filter((e) => !held.has(refStr(e.input))).map(asLedger)
      return (more.length ? ledger.evaluateTx(unhex(tx), more) : ledger.evaluateTx(unhex(tx)))
        .map((r) => ({
          tag: r.tag.toLowerCase(),
          index: r.index,
          mem: Number(r.budget.memory),
          steps: Number(r.budget.steps),
        }))
    } catch (e) {
      throw new ScriptRejected(e.message)
    }
  }
  const send = async (tx) => {
    const id = resolveTxHash(tx)
    const body = Transaction.fromCbor(tx).body()
    const result = ledger.submitTx(unhex(tx))
    if (!result.isSuccess)
      throw Error("Ledger rejected " + result.errorRule + " " + result.error?.slice(0, 340))
    assert.equal(result.txHash, id)
    for (const r of body.inputs().values()) spent.set(r.transactionId() + "#" + r.index(), id)
    records.set(id, {
      hash: id,
      block: tip().hash,
      block_height: height,
      slot: tip().slot,
      valid_contract: true,
    })
    index()
    for (const [i] of body.outputs().entries()) {
      const output = history.get(id + "#" + i)
      const u = fromMesh(output, { policy: manifest.drawPolicy, factory: manifest.factoryHash })
      if (!u.datum?.terms) continue
      const draw = u.datum.terms.drawId
      const summary = summaries.get(draw) ?? { complete: true, contributions: [], checkpoints: 0 }
      if (u.kind === "node") {
        summary.issued = u.datum.sold
        if (u.datum.contributions > summary.contributions.length) {
          assert.equal(u.datum.contributions, summary.contributions.length + 1)
          summary.contributions.push({
            hash: id,
            lower: String(body.validityStartInterval()),
            upper: String(body.ttl()),
            included: String(tip().slot),
          })
        }
      }
      if (u.kind === "verify") {
        if (summary.begun) summary.checkpoints++
        summary.begun = true
        summary.lastHash = id
      }
      if (u.kind === "pot" && u.datum.status.kind === "settled") summary.winner = u.datum.status.winner
      summaries.set(draw, summary)
    }
    advance(3)
    return id
  }
  const execute = async (built) => send(await addWitnesses(built.tx, worker.sign(resolveTxHash(built.tx))))
  const wallet = { address: workerAddress, utxos: () => provider.fetchAddressUTxOs(workerAddress) }
  const snapshot = (account) => {
    assert([key, buyerKey].includes(account))
    const target = account === key ? actor : buyer
    return ledger
      .getUtxos()
      .filter((u) => u.address === target)
      .map((u) => ({ hex: hex(u.toCbor()), collateral: u.txHash === ref(account === key ? 2 : 11).txHash }))
  }
  return {
    ledger,
    actor,
    manifest,
    meshBuilder,
    evaluate,
    clock,
    provider,
    send,
    execute,
    wallet,
    advance,
    records,
    snapshot,
    all,
  }
}
