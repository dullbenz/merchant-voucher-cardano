// TEST-ONLY, DEVNET-ONLY replay of the closed demo identity (spec/settle.md,
// section 12): lotbill_demo applied with the one-shot demo_gate, a real
// ContractsLibrary Settings instance, two fixtures (refund, settle) with
// distinct seeds, two designated buyers who fund their own tickets, and a
// starter and a cleaner outside the buyer set to show that proof, settlement
// and cleanup stay open. It refuses to run unless the endpoints are local and
// the chain is a Yaci testnet with network magic 42. Every wallet is a
// throwaway devnet wallet; one funder is topped up by the local faucet and
// distributes to the actors in one transaction, as on Preprod.
//
// mode "preprod" (closed TEST-ADA demo): the same sequence on Preprod with
// disposable keys from a local key directory and one funder address. It
// refuses to start without the explicit C2 go token, and verifies network
// magic 1, the pinned block and the protocol limits before any transaction.
// Errors are scrubbed of the provider URL; no key or mnemonic is logged.
// Parameters are applied to a copy of the blueprint by `aiken blueprint
// apply` (MeshJS cannot decode these scripts); nothing reads on-chain source.
import { topupOnTestChain } from "./test-faucet.mjs"
import { readFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"
import { blake2b } from "@meshsdk/core-cst"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { existsSync, chmodSync } from "node:fs"
import { MeshWallet, TxBuilder, YaciProvider, BlockfrostProvider, customNetwork, toUtxo, deserializeDatum, serializePlutusScript, applyCborEncoding, serializeData, deserializeAddress, spend, mint, guard, referenceInput, output, validity } from "@meshsdk/core"
import { launchSettings, settingsRefFor, ProtocolSettings, DEFAULT_PARAMS } from "./settings.ts"
import { runExpSteps, proverSplit } from "./exp-steps.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const TITLE = "lotbill_demo.lotbill_demo.spend"
const GATE = "demo_gate.demo_gate.mint"
// Labelled devnet values of the demo parameters (spec/settle.md, section 12).
export const DEVNET_CONFIG = { magic: 42, sale: 180000, refundDelay: 30000, settleDelay: 900000 }
export const PREPROD_CONFIG = { magic: 1, sale: 1200000, refundDelay: 1200000, settleDelay: 7200000 }
// Pinned Preprod identity: shelley genesis and block 5,500,000 (Koios and the
// Mithril Preprod aggregator, read 2026-12-12).
export const PREPROD_IDENTITY = { magic: 1, systemStart: 1654041600, height: 5500000, hash: "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8" }
// The explicit go: only after the C2 checkpoint is approved.
export const PREPROD_GO = "C2-approved-closed-preprod-demo"
// Each actor's share of one funder transfer, in tADA (spec/settle.md 12.8).
// The devnet replay uses the same amounts, so the bound is tested.
export const FUNDS = { platform: 15, creator: 135, A: 55, B: 55, C: 20, D: 45 }
export const FUNDER_MIN = Object.values(FUNDS).reduce((n, x) => n + x, 0) + 5
const PACE = {
  devnet: { poll: 800, polls: 65, ttl: 90000, refundClose: 30000, settleClose: 65000, proposeTtl: 20000 },
  preprod: { poll: 5000, polls: 180, ttl: 600000, refundClose: 600000, settleClose: 900000, proposeTtl: 600000 },
}
export const SETTLE_DELAY = DEVNET_CONFIG.settleDelay
export const SHORT_DELAY = DEVNET_CONFIG.refundDelay
const VERIFY_DEPOSIT = 12000000n
const PRICE = 5000000n, SEED = 3000000n, POT = 8000000n, NODE = 3000000n, REWARD = 2000000n
// Local guard inside the project ceilings (4.95 M memory, 3 B CPU, 16,384 bytes).
const GUARD = { mem: 4720000, cpu: 2820000000, bytes: 15400 }
const STEP_CEILING = 40 // local demo ceiling for VerifySteps (50-transaction fallback)
const STEP_UNIT_MARGIN = 1.02 // committed steps declare 2 % above their evaluated units

/**
 * Devnet only: the most verifier D can pay in fees for a valid verification,
 * in whole tADA. The number of steps depends on the transcript (18 to 28 seen
 * so far), so this covers the local ceiling of STEP_CEILING steps, each at
 * the most a committed step may declare (the guard plus its unit margin),
 * plus the reference-script fee for a script no larger than one transaction
 * (Conway's tiered fee: 25,600-byte tiers, each 1.2 times dearer).
 */
export function verifierFeeHeadroom(pp) {
  for (const k of ["minFeeA", "minFeeB", "priceMem", "priceStep", "minFeeRefScriptCostPerByte"]) {
    if (!(Number.isFinite(pp?.[k]) && pp[k] > 0)) throw Error("verifier headroom: protocol parameter " + k + " missing or invalid")
  }
  const refScriptFee = bytes => {
    let fee = 0, price = pp.minFeeRefScriptCostPerByte, left = bytes
    while (left > 0) { const n = Math.min(left, 25600); fee += n * price; left -= n; price *= 1.2 }
    return Math.ceil(fee)
  }
  const step = pp.minFeeB + pp.minFeeA * GUARD.bytes
    + Math.ceil(pp.priceMem * GUARD.mem * STEP_UNIT_MARGIN) + Math.ceil(pp.priceStep * GUARD.cpu * STEP_UNIT_MARGIN)
    + refScriptFee(16384)
  return Math.ceil((STEP_CEILING * step) / 1000000)
}

function describe(e) {
  if (e instanceof Error) return e.message
  try { return JSON.stringify(e).slice(0, 600) } catch { return String(e) }
}

function localUrl(raw, name) {
  const u = new URL(raw)
  if (!["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) throw Error(name + " must be a local devnet endpoint")
  return raw
}

export class ScriptRejected extends Error {}
class StopRequested extends Error {}
/** The one stop point a resume accepts: where the Preprod run of 9eb1afc stopped. */
export const RESUME_POINT = ["distribute", "settings-launch", "fixture-seeds", "reference", "timeout-create", "timeout-buy-1-A"]
/**
 * Resume guard, before any chain read: the evidence must end exactly at
 * RESUME_POINT, with every identity field present. Anything else is refused.
 */
export function checkResumeEvidence(ev) {
  const confirmed = (ev?.log ?? []).filter(r => r.hash).map(r => r.label)
  if (JSON.stringify(confirmed) !== JSON.stringify(RESUME_POINT)) throw Error("resume: the evidence does not end exactly at the supported stop point")
  for (const k of ["policy", "gate", "creator"]) if (!/^[0-9a-f]{56}$/.test(ev[k] ?? "")) throw Error("resume: evidence lacks " + k)
  if (!ev.settings?.policy || !ev.seeds?.refund || !ev.seeds?.settle || !Array.isArray(ev.buyers) || ev.buyers.length !== 2) throw Error("resume: evidence lacks identity fields")
  if (ev.seeds.refund.split("#")[0] !== ev.seeds.settle.split("#")[0]) throw Error("resume: seeds are not from one transaction")
  if (ev.complete) throw Error("resume: the evidence is of a completed run")
  for (const r of ["funder", "platform", "creator", "A", "B", "C", "D"]) if (!ev.actors?.[r]) throw Error("resume: evidence lacks actor " + r)
  return confirmed
}
/**
 * Parse an evaluation answer from the provider's `/utils/txs/evaluate/utxos
 * ?version=6` (Ogmios v6 JSON-RPC, verified on the Preprod provider).
 *
 * Counts as a validator decision only:
 *   - success: `result` is a non-empty list of {validator, budget} whose
 *     memory and cpu are positive integers → the per-redeemer budgets;
 *   - rejection: `error.code` 3010 whose `data` is a non-empty list in which
 *     every entry's error code is 3012 (a script evaluated to failure)
 *     → ScriptRejected.
 * Everything else throws a plain Error and is never a decision: a malformed
 * transaction (-32602), phase-one or missing-script errors, an empty v5
 * `ScriptFailures`, any other shape, or a transport failure.
 *
 * `legacy` (devnet only, where every answer is also cross-checked against the
 * node's own Ogmios): Yaci wraps answers in {status_code, message} and may
 * answer success in the Ogmios v5 `EvaluationResult` shape.
 */
export function parseEvaluation(body, { legacy = false } = {}) {
  let j
  try { j = typeof body === "string" ? JSON.parse(body) : body } catch { throw Error("evaluation: not JSON") }
  if (legacy && typeof j?.message === "string" && j.message.trim().startsWith("{")) {
    try { j = JSON.parse(j.message) } catch { throw Error("evaluation: wrapped answer is not JSON") }
  }
  const positive = n => Number.isSafeInteger(n) && n > 0
  // Success: the list of {validator, budget}, bare (the Preprod provider's
  // answer, captured 2026-12-13) or as a JSON-RPC `result`.
  const list = Array.isArray(j) ? j : Array.isArray(j?.result) ? j.result : null
  if (list) {
    if (list.length === 0) throw Error("evaluation: empty result")
    return list.map(r => {
      const memory = r?.budget?.memory, steps = r?.budget?.cpu
      if (!positive(memory) || !positive(steps) || typeof r?.validator?.purpose !== "string") throw Error("evaluation: malformed budget")
      return { memory, steps }
    })
  }
  const error = j?.error ?? (legacy ? j : undefined)
  if (error?.code === 3010) {
    if (Array.isArray(error.data) && error.data.length > 0 && error.data.every(x => x?.error?.code === 3012)) throw new ScriptRejected("validator failed")
    throw Error("evaluation: 3010 without a validator failure for every entry")
  }
  if (legacy && j?.result?.EvaluationResult) {
    const out = Object.values(j.result.EvaluationResult).map(x => ({ memory: Number(x.memory), steps: Number(x.steps) }))
    if (out.length === 0 || out.some(x => !positive(x.memory) || !positive(x.steps))) throw Error("evaluation: malformed legacy budget")
    return out
  }
  throw Error("evaluation: no validator decision (" + JSON.stringify(error ?? j?.result ?? j).slice(0, 200) + ")")
}

/** Apply one parameter (Plutus Data, CBOR hex) to a validator of a blueprint copy. */
function applyParam(blueprint, module, validator, cbor) {
  // One call applies the next unapplied parameter.
  const dir = mkdtempSync(resolve(tmpdir(), "lotbill-demo-"))
  try {
    writeFileSync(resolve(dir, "in.json"), JSON.stringify(blueprint))
    const run = spawnSync("aiken", ["blueprint", "apply", "-i", "in.json", "-o", "out.json", "-m", module, "-v", validator, cbor], { cwd: dir, encoding: "utf8" })
    if (run.status !== 0) throw Error("aiken blueprint apply failed: " + run.stderr.slice(-400))
    return JSON.parse(readFileSync(resolve(dir, "out.json")))
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export async function runDemoReplay({ mode = "devnet", indexerUrl, adminUrl, ogmiosUrl, blueprint, preprod = {}, onRow = () => {}, stopAfter, resume, keysDir: givenKeys, preflight = false }) {
  if (resume) checkResumeEvidence(resume)
  if (preflight && !resume) throw Error("preflight needs the stopped run's evidence")
  if (mode !== "devnet" && mode !== "preprod") throw Error("mode must be devnet or preprod")
  const devnet = mode === "devnet"
  if (!devnet && !preflight && preprod.go !== PREPROD_GO) throw Error("Preprod transactions need the explicit C2 go")
  if (!devnet && !preprod.keysDir) throw Error("Preprod needs a key directory")
  const pace = PACE[mode]
  let provider, network, evalBase, scrub = x => x
  if (devnet) {
    localUrl(indexerUrl, "INDEXER_URL")
    localUrl(adminUrl, "YACI_ADMIN_URL")
    localUrl(ogmiosUrl.replace(/^ws/, "http"), "OGMIOS_URL")
    provider = new YaciProvider(indexerUrl, adminUrl)
    const block = await provider.get("blocks/latest")
    const start = Number(block.time) * 1000 - 1000 * Number(block.slot)
    network = customNetwork({ name: "devnet", magic: 42, systemStart: start, slotLengthMs: 1000, epochLength: 432000 })
    network.start = start
    evalBase = indexerUrl.replace(/\/$/, "")
  } else {
    const url = String(preprod.url ?? "")
    if (!url.startsWith("https://")) throw Error("Preprod needs the provider URL (server-side only)")
    const host = new URL(url).host
    scrub = x => String(x).split(url).join("<provider>").split(host).join("<provider>")
    provider = new BlockfrostProvider(url)
    network = "preprod"
    evalBase = url.replace(/\/$/, "")
  }
  const plutus = JSON.parse(readFileSync(blueprint))
  for (const title of [TITLE, GATE]) if (!plutus.validators.some(v => v.title === title)) throw Error("blueprint has no " + title + "; run the on-chain build")
  const cfg = devnet ? DEVNET_CONFIG : PREPROD_CONFIG
  let code, p, address, gateCode, gateHash, script
  const builder = new TxBuilder({ provider, network, evaluator: null })
  // Ogmios (devnet only): chain identity and a cross-check of every evaluation.
  const ws = devnet ? new WebSocket(ogmiosUrl) : null
  if (ws) await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail })
  let id = 0
  const rpc = (method, params) => new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(Error("Ogmios timeout")), 15000)
    ws.onmessage = ev => {
      clearTimeout(timer)
      const msg = JSON.parse(ev.data)
      if (msg.error) fail(new Error(JSON.stringify(msg.error).slice(0, 900)))
      else ok(msg.result)
    }
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }))
  })
  // Evaluation through the provider's HTTP API (Blockfrost shape), both modes.
  async function evalHttp(cbor) {
    let res
    try {
      res = await fetch(evalBase + "/utils/txs/evaluate/utxos?version=6", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cbor, additionalUtxoSet: [] }) })
    } catch { throw Error("evaluation: transport failure") }
    // Blockfrost answers 200 for decisions; Yaci (devnet) answers 400 for rejections.
    if (res.status !== 200 && !(devnet && res.status === 400)) throw Error("evaluation: HTTP " + res.status)
    return parseEvaluation(await res.text(), { legacy: devnet })
  }
  const evidence = { mode, iterations: 1024, networkMagic: cfg.magic, config: cfg, funds: FUNDS, evaluator: devnet ? "provider HTTP ?version=6, cross-checked with node Ogmios v6" : "provider HTTP ?version=6 (strict v6)", log: [] }
  let current = "start"
  // Keys: devnet brews throwaway mnemonics into a temporary directory;
  // Preprod reads the disposable ones. Neither is ever printed.
  const keysDir = givenKeys ?? (devnet ? mkdtempSync(resolve(tmpdir(), "lotbill-demo-keys-")) : preprod.keysDir)
  try {
    if (devnet) {
      // Chain identity: an isolated Yaci testnet, never a public network.
      const genesis = await rpc("queryNetwork/genesisConfiguration", { era: "shelley" })
      if (genesis.network !== "testnet" || genesis.networkMagic !== 42 || Date.parse(genesis.startTime) !== network.start) throw Error("expected the isolated Yaci devnet (testnet, magic 42)")
      const limits = await rpc("queryLedgerState/protocolParameters", {})
      if (limits.version.major !== 11 || limits.maxTransactionSize.bytes !== 16384) throw Error("unexpected local protocol parameters")
      evidence.chain = { magic: genesis.networkMagic, network: genesis.network, startTime: genesis.startTime, protocol: limits.version.major }
    } else {
      // Chain identity: Preprod by magic, system start and the pinned block.
      const g = await provider.get("genesis")
      if (Number(g.network_magic) !== PREPROD_IDENTITY.magic || Number(g.system_start) !== PREPROD_IDENTITY.systemStart) throw Error("not Preprod (magic or system start)")
      const pinned = await provider.get("blocks/" + PREPROD_IDENTITY.height)
      if (pinned.hash !== PREPROD_IDENTITY.hash) throw Error("pinned Preprod block does not match")
      const pp = await provider.get("epochs/latest/parameters")
      if (Number(pp.protocol_major_ver) !== 11 || Number(pp.max_tx_size) !== 16384 || Number(pp.coins_per_utxo_size) !== 4310) throw Error("unexpected Preprod protocol parameters")
      evidence.chain = { magic: 1, network: "preprod", pinnedBlock: PREPROD_IDENTITY.height, protocol: 11 }
    }

    const wait = ms => new Promise(r => setTimeout(r, ms))
    const tip = async () => Number((await provider.get("blocks/latest")).time) * 1000
    const after = async deadline => { while (await tip() < deadline + 1000) await wait(1200) }
    const bytes = (n, k) => BigInt(n).toString(16).padStart(2 * k, "0")
    const H = (...parts) => blake2b.hash(parts.join(""), 32)
    const ascii = s => Buffer.from(s).toString("hex")
    const constr = (alternative, ...fields) => ({ alternative, fields })
    const C = (...fields) => constr(0, ...fields)
    const none = constr(1)
    const bool = x => constr(x ? 1 : 0)
    const form = ab => C(...ab.map(BigInt))
    const data = x => ({ type: "CBOR", content: serializeData(x) })
    const inline = x => ({ type: "inline", data: data(x) })
    const ref = u => C(u.txHash, BigInt(u.outputIndex))
    const txid = u => H(u.txHash, bytes(u.outputIndex, 4))
    const tagged = (token, lovelace) => ({ lovelace, [p + token]: 1n })
    const ada = (addr, lovelace) => output({ address: addr, value: { lovelace } })
    const asset = (token, lovelace, datum) => output({ address, value: tagged(token, lovelace), datum: inline(datum) })
    const asAddr = a => C(C(a.key), C(C(C(a.stake))))
    const verifyToken = (draw, anchor) => blake2b.hash(ascii("LOTBILL/v2/verify") + p + draw + anchor.txHash + bytes(anchor.outputIndex, 4), 28)
    const note = row => {
      evidence.log.push(row)
      onRow(row)
      if (row.hash && row.label === stopAfter) throw new StopRequested(row.label)
    }
    let reference, buyerKeys, settingsUtxo

    async function actor(name) {
      const file = resolve(keysDir, name + ".mnemonic")
      if (!existsSync(file)) {
        if (!devnet) throw Error("missing key for " + name)
        writeFileSync(file, MeshWallet.brew().join(" ") + "\n", { mode: 0o600 })
      }
      chmodSync(file, 0o600)
      const words = readFileSync(file, "utf8").trim().split(/\s+/)
      const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } })
      await wallet.init()
      const addr = await wallet.getChangeAddress()
      const parsed = deserializeAddress(addr)
      const a = { name, address: addr, wallet, key: parsed.pubKeyHash, stake: parsed.stakeCredentialHash }
      if (!a.key || !a.stake) throw Error("base address required")
      return a
    }
    const lovelaceAt = async a => (await provider.fetchAddressUTxOs(a.address)).reduce((n, u) => n + BigInt(u.output.amount.find(x => x.unit === "lovelace")?.quantity ?? 0), 0n)
    async function untilFunded(a, min) {
      for (let i = 0; i < pace.polls; i++) {
        if (await lovelaceAt(a) >= min) return
        await wait(pace.poll)
      }
      throw Error("funds did not arrive for " + a.name)
    }
    // Devnet only: the faucet tops up the funder (retried, bounded).
    async function faucet(a, ada) {
      for (let attempt = 0; ; attempt++) {
        try { await topupOnTestChain(provider, a.address, String(ada)); break } catch (e) {
          if (attempt >= 10) throw Error("faucet top-up failed: " + describe(e))
          await wait(2000 + 500 * attempt)
        }
      }
    }
    // Fixture seeds are kept out of coin selection until their creation spends them.
    const reserved = new Set()
    const key = u => (u.input ?? u).txHash + "#" + (u.input ?? u).outputIndex
    const getPayer = async a => ({ changeAddress: a.address, utxos: (await provider.fetchAddressUTxOs(a.address)).filter(u => !u.output.scriptRef && !reserved.has(key(u)) && !u.output.amount.some(x => p && x.unit.startsWith(p))) })
    const greatest = async a => {
      const payer = await builder.readPayer(await getPayer(a))
      return [...payer.utxos].filter(u => Object.keys(u.value).length === 1).sort((u, v) => Number(v.value.lovelace - u.value.lovelace))[0]
    }
    const stamp = async deadline => {
      const now = await tip()
      return validity({ from: now - 2000, until: Math.min(deadline ?? now + pace.ttl, now + pace.ttl) })
    }
    const minting = (assets, action) => mint.plutus({ script: { reference }, policyId: p, assets, redeemer: { data: data(action), exUnits: { mem: 3450000, steps: 2000000000 } } })
    const gateMint = (draw, seed) => mint.plutus({ script: { code: gateCode, version: "V3" }, policyId: gateHash, assets: { [draw]: 1n }, redeemer: { data: data(ref(seed)), exUnits: { mem: 1200000, steps: 600000000 } } })
    const spendScript = (utxo, action = C(), units = { mem: 420000, steps: 240000000 }) => spend.plutus({ utxo, script: { reference }, redeemer: { data: data(action), exUnits: units } })
    const read = utxo => referenceInput({ utxo })
    const guardKey = a => guard.pubKey({ address: a.address })
    const build = async (a, parts) => builder.build(parts, { payer: await getPayer(a) })
    async function evaluate(b) {
      if (!b.redeemers.length) return { mem: 0, cpu: 0 }
      const cbor = b.signedTx ?? b.tx
      let http, rejected = false
      try { http = await evalHttp(cbor) } catch (e) { if (!(e instanceof ScriptRejected)) throw e; rejected = true }
      if (devnet) {
        // The node's own Ogmios must agree with the provider's answer.
        let node, nodeRejected = false
        try { node = await rpc("evaluateTransaction", { transaction: { cbor } }) } catch (e) { if (!e.message.includes('"code":3012')) throw e; nodeRejected = true }
        if (nodeRejected !== rejected) throw Error("provider and node evaluations disagree")
        if (!rejected) {
          const sum = k => node.reduce((s, r) => s + r.budget[k], 0)
          if (sum("memory") !== http.reduce((s, r) => s + r.memory, 0) || sum("cpu") !== http.reduce((s, r) => s + r.steps, 0)) throw Error("provider and node budgets disagree")
        }
      }
      if (rejected) throw new ScriptRejected("validator failed")
      if (http.length !== b.redeemers.length) throw Error("missing execution budget")
      return { mem: http.reduce((s, r) => s + r.memory, 0), cpu: http.reduce((s, r) => s + r.steps, 0) }
    }
    // An invalid transition: built and evaluated by the node's Ogmios, never submitted.
    async function reject(label, a, parts, extra = {}) {
      current = label
      const b = await build(a, parts)
      try { await evaluate(b) } catch (e) {
        if (!(e instanceof ScriptRejected)) throw e
        note({ label, evalRejected: true, ...extra })
        return
      }
      throw Error("invalid transition accepted: " + label)
    }
    async function post(label, a, b, extra = {}) {
      current = label
      await b.sign({ signers: a.wallet })
      const { mem, cpu } = await evaluate(b)
      const size = b.signedTx.length / 2
      const row = { label, by: a.name, hash: b.txHash, mem, cpu, bytes: size, declaredMem: Number(b.exUnits.mem), declaredCpu: Number(b.exUnits.steps), redeemers: b.redeemers.length, fee: Number(b.fee), ...extra }
      if (mem > row.declaredMem || cpu > row.declaredCpu || size > 16384 || row.declaredMem > 4950000 || row.declaredCpu > 3000000000) throw Error("budget " + JSON.stringify(row))
      if (preflight) throw Error("preflight never submits")
      const hash = await provider.submitTx(b.signedTx)
      if (hash !== b.txHash) throw Error("submitted hash mismatch")
      for (let i = 0; i < pace.polls; i++) {
        let observed = []
        try { observed = await provider.fetchUTxOs(hash) } catch {}
        if (observed.length && (await provider.fetchAddressUTxOs(a.address)).some(u => u.input.txHash === hash)) {
          for (const o of b.outputs) {
            const match = observed.find(u => u.input.outputIndex === o.outputIndex)?.output
            if (!match || match.address !== o.address || o.datum?.data.content !== match.plutusData) throw Error("output mismatch " + label)
            for (const [unit, amount] of Object.entries(o.value)) {
              if (BigInt(match.amount.find(m => m.unit === unit)?.quantity ?? 0) !== amount) throw Error("amount mismatch " + label)
            }
          }
          row.outputs = b.outputs.map(o => ({ address: o.address, lovelace: String(o.value.lovelace) }))
          note(row)
          return b.outputs
        }
        await wait(pace.poll)
      }
      throw Error("unconfirmed " + hash)
    }
    const send = async (label, a, parts, extra) => { current = label; return post(label, a, await build(a, parts), extra) }

    // At most one split: an unsplit root holds both children's deposits and the reward.
    const reserve = n => n.h === 1 && !n.split ? 3n * NODE + REWARD : NODE
    const proceedsOf = d => PRICE * BigInt(d.sales.reduce((n, s) => n + s.qty, 0))
    const open = C()
    const potData = d => C(d.t, d.status, d.nodes ?? none, BigInt(d.closed ?? 0))
    const potValue = d => d.status.alternative === 2 ? POT : POT + SEED + (d.status.alternative === 1 && d.closed ? proceedsOf(d) : 0n)
    const potOutput = d => asset(d.draw, potValue(d), potData(d))
    const nodeData = n => C(n.d.t, BigInt(n.h), BigInt(n.sold), BigInt(n.refunded), n.acc, bool(n.split), n.merged ?? none)
    const nodeOutput = n => asset(n.name, reserve(n) + PRICE * BigInt(n.sold - n.refunded), nodeData(n))
    const newNode = (d, h) => {
      const name = d.draw + bytes(h, 2)
      return { d, name, h, sold: 0, refunded: 0, split: false, acc: H(ascii("LOTBILL/v2/node0"), bytes(cfg.magic, 4), p, d.draw, bytes(h, 2)) }
    }

    const termsOf = (draw, bank, close, delay) => C(draw, asAddr(bank), PRICE, BigInt(close), SEED, POT, NODE, REWARD, 1024n, BigInt(delay), buyerKeys)
    async function createParts(bank, seed, short, overrides = {}) {
      const draw = txid(seed).slice(0, 48)
      const now = await tip()
      const delay = short ? cfg.refundDelay : cfg.settleDelay
      const close = now + (short ? pace.refundClose : pace.settleClose)
      const t = overrides.t ?? termsOf(draw, bank, close, delay)
      const d = { draw, close, delay, t, status: open, tree: {}, sales: [], name: short ? "timeout" : "settle" }
      const n = newNode(d, 1)
      d.tree[1] = n
      const settings = await settingsUtxo()
      const parts = [spend.pubKey({ utxo: seed }), guardKey(bank), read(settings), minting({ [draw]: 1n, [n.name]: 1n }, C(t, ref(seed))), ...(overrides.noGate ? [] : [gateMint(draw, seed)]), potOutput(d), nodeOutput(n), await stamp(close - 1000)]
      return { d, n, parts }
    }
    async function create(bank, seed, short) {
      const { d, n, parts } = await createParts(bank, seed, short)
      reserved.delete(key(seed))
      const out = await send(d.name + "-create", bank, parts)
      d.pot = out[0]
      n.utxo = out[1]
      return d
    }
    // A designated buyer pays for its own tickets: every non-node input is its own key UTxO.
    async function buy(d, a, h, qty, { outsider, label, on } = {}) {
      const extra = on ? { on } : {}
      const n = d.tree[h]
      const funding = await greatest(a)
      const name = n.name + bytes(n.sold, 3) + bytes(qty, 3)
      const acc = H(n.acc, name, funding.txHash, bytes(funding.outputIndex, 4))
      const next = { ...n, sold: n.sold + qty, acc }
      const tokens = { [name]: 1n }
      const more = []
      if (qty === 2 && !n.split) {
        next.split = true
        for (const child of [2, 3]) {
          const x = newNode(d, child)
          tokens[x.name] = 1n
          more.push({ x, out: nodeOutput(x) })
        }
      }
      const action = constr(1, ref(n.utxo), ref(funding), asAddr(a), BigInt(qty))
      const parts = [spendScript(n.utxo), spend.pubKey({ utxo: funding }), guardKey(a), minting(tokens, action), nodeOutput(next), output({ address: a.address, value: tagged(name, 3000000n) }), ...more.map(m => m.out), await stamp(d.close - 1000)]
      if (label && !outsider) { await reject(label, a, parts, extra); return }
      if (outsider) {
        // Outsider money in a buy: the outsider's UTxO joins the inputs.
        const stranger = await greatest(outsider)
        await reject(label, a, [...parts, spend.pubKey({ utxo: stranger }), guardKey(outsider)], extra)
        return
      }
      if (qty === 2) {
        const invalid = [...parts]
        invalid[4] = nodeOutput({ ...next, acc: n.acc })
        await reject("wrong-accumulator", a, invalid)
        const unsplit = [...parts]
        unsplit[4] = nodeOutput({ ...next, split: false })
        await reject("split-node-recreated-unsplit", a, unsplit)
      }
      const out = await send(d.name + "-buy-" + h + "-" + a.name, a, parts)
      next.utxo = out[0]
      d.tree[h] = next
      for (const [i, m] of more.entries()) d.tree[m.x.h] = { ...m.x, utxo: out[2 + i] }
      d.sales.push({ a, name, receipt: out[1], qty, h, funding })
    }
    async function merge(d, h, bank) {
      const n = d.tree[h]
      const l = d.tree[2], r = d.tree[3]
      const part = x => n.split ? x.digest + bytes(x.sold, 4) : "00".repeat(36)
      const digest = H(ascii("LOTBILL/v2/node"), bytes(h, 2), n.acc, bytes(n.sold, 4), part(l), part(r))
      const merged = C(C(BigInt(n.split ? l.sold : 0), BigInt(n.split ? r.sold : 0), n.split ? 3n : 1n, digest))
      const m = { ...n, digest, merged }
      const inputs = n.split ? [read(l.utxo), read(r.utxo)] : []
      await after(d.close + 2000)
      const [utxo] = await send(d.name + "-merge-" + h, bank, [spendScript(n.utxo, constr(1), { mem: 2600000, steps: 1700000000 }), ...inputs, nodeOutput(m), await stamp()])
      d.tree[h] = { ...m, utxo }
    }

    // Resume: rebuild the refund fixture exactly as the stopped run left it,
    // from chain data only. Every UTxO must be unspent and every datum must
    // equal, byte for byte, the one this code would have produced.
    async function reconstructRefundFixture() {
      const draw = txid({ txHash: resume.seeds.refund.split("#")[0], outputIndex: Number(resume.seeds.refund.split("#")[1]) }).slice(0, 48)
      const atScript = await provider.fetchAddressUTxOs(address)
      const holding = unit => atScript.filter(u => u.output.amount.some(x => x.unit === unit && x.quantity === "1"))
      const pots = holding(p + draw), nodes = holding(p + draw + bytes(1, 2))
      if (pots.length !== 1 || nodes.length !== 1) throw Error("resume: the refund fixture's pot or node is not unique and unspent")
      const [potU, nodeU] = [pots[0], nodes[0]]
      if (key(potU) !== hashOf("timeout-create") + "#0" || key(nodeU) !== hashOf("timeout-buy-1-A") + "#0") throw Error("resume: pot or node is not where the stopped run left it")
      const fields = deserializeDatum(potU.output.plutusData).fields
      const close = Number(fields[0].fields[3].int)
      const d = { draw, close, delay: cfg.refundDelay, t: termsOf(draw, admin, close, cfg.refundDelay), status: open, tree: {}, sales: [], name: "timeout" }
      if (potU.output.plutusData !== serializeData(potData(d)) || BigInt(potU.output.amount.find(x => x.unit === "lovelace").quantity) !== potValue(d)) throw Error("resume: the pot datum or value differs")
      // The buy's funding input is the one whose reference reproduces the node's accumulator.
      const n0 = newNode(d, 1)
      const name = n0.name + bytes(0, 3) + bytes(1, 3)
      const buyIo = await provider.get("txs/" + hashOf("timeout-buy-1-A") + "/utxos")
      const matches = buyIo.inputs.filter(i => !i.collateral && !i.reference && i.address === A.address).map(i => {
        const n = { ...n0, sold: 1, acc: H(n0.acc, name, i.tx_hash, bytes(i.output_index, 4)) }
        return serializeData(nodeData(n)) === nodeU.output.plutusData ? { n, funding: { txHash: i.tx_hash, outputIndex: i.output_index } } : null
      }).filter(Boolean)
      if (matches.length !== 1) throw Error("resume: the node datum is not reproduced by exactly one funding input")
      const { n, funding } = matches[0]
      if (BigInt(nodeU.output.amount.find(x => x.unit === "lovelace").quantity) !== reserve(n) + PRICE) throw Error("resume: the node value differs")
      const receipt = (await provider.fetchAddressUTxOs(A.address)).find(u => key(u) === hashOf("timeout-buy-1-A") + "#1" && u.output.amount.some(x => x.unit === p + name && x.quantity === "1"))
      if (!receipt) throw Error("resume: A's receipt is not unspent where the buy put it")
      d.pot = toUtxo(potU)
      d.tree[1] = { ...n, utxo: toUtxo(nodeU) }
      d.sales.push({ a: A, name, receipt: toUtxo(receipt), qty: 1, h: 1, funding })
      evidence.refundFixture = { draw, close: new Date(close).toISOString(), refundOpens: new Date(close + cfg.refundDelay).toISOString(), funding: funding.txHash + "#" + funding.outputIndex }
      return d
    }

    // ---- Timeout draw: never verified; refunds open at its deadline. ----
    async function expired(d, bank) {
      const { a, receipt, name } = d.sales[0]
      const n = d.tree[1], updated = { ...n, refunded: 1 }
      const parts = [spendScript(n.utxo), spend.pubKey({ utxo: receipt }), guardKey(a), read(d.pot), minting({ [name]: -1n }, constr(7, ref(n.utxo), ref(receipt), name)), nodeOutput(updated), ada(a.address, PRICE)]
      // Run only while the window is shut at the transaction's own lower bound,
      // fixed from one reading of the chain time.
      const now = await tip()
      if (now - 2000 < d.close + d.delay) await reject("early-refund", a, [...parts, validity({ from: now - 2000, until: Math.min(now + pace.ttl, d.close + d.delay + pace.ttl) })])
      else note({ label: "early-refund", notRun: "time-barred: the refund window opened at " + new Date(d.close + d.delay).toISOString() })
      await after(d.close + d.delay + 2000)
      const bad = [...parts]
      bad[6] = ada(a.address, PRICE - 1n)
      await reject("short-refund", a, [...bad, await stamp()])
      const [u] = await send("timeout-refund", a, [...parts, await stamp()])
      const next = { ...d, closed: 1, nodes: C(1n) }
      const [pot] = await send("timeout-close", bank, [spendScript(d.pot), spendScript(u), minting({ [n.name]: -1n }, constr(8, ref(d.pot), ref(u))), potOutput(next), ada(bank.address, reserve(n)), await stamp()])
      await send("timeout-reclaim", bank, [spendScript(pot), minting({ [d.draw]: -1n }, constr(9, ref(pot))), ada(bank.address, POT + SEED)])
      evidence.refund = { address: a.address, amount: String(PRICE) }
    }

    // A Verify instance. `proof` null makes a well-formed but unprovable
    // instance (reduced forms of D = -7): it can begin but never advance.
    function instance(d, starter, anchor, proof, digest, total) {
      const token = verifyToken(d.draw, anchor)
      const pf = proof ?? { y: ["1", "1"], pi: ["1", "1"], d: "-7", ell: "11" }
      const datum = phase => C(d.t, digest, BigInt(total), form(pf.y), form(pf.pi), BigInt(pf.d), BigInt(pf.ell), phase, ref(anchor), asAddr(starter))
      return { token, datum, starter, anchor }
    }
    async function begin(d, v, label) {
      const root = d.tree[1]
      const first = v.datum(constr(0, 0n, 0n))
      const parts = [spend.pubKey({ utxo: v.anchor }), read(root.utxo), read(d.pot), minting({ [v.token]: 1n }, constr(2, first, ref(v.anchor))), asset(v.token, VERIFY_DEPOSIT, first), await stamp()]
      const [state] = await send(label, v.starter, parts)
      return state
    }
    const discardParts = async (v, state, d, to, amount) => [spendScript(state), minting({ [v.token]: -1n }, constr(4, ref(state))), ...(d ? [read(d.pot)] : []), ada(to, amount), await stamp()]

    async function verify(d, bank, starter, rivals) {
      const root = d.tree[1]
      const total = d.sales.reduce((n, s) => n + s.qty, 0)
      const digest = H(ascii("LOTBILL/v2/transcript"), bytes(cfg.magic, 4), p, d.draw, root.digest, bytes(total, 4))
      // The prover inherits this environment: LOTBILL_FACTOR_HELPER (an absolute
      // path to a reviewed local build) opts in to factor witnesses; unset is the default.
      const started = Date.now()
      const run = spawnSync("python3", ["-B", resolve(here, "../vdf/prove_settle.py"), digest], { encoding: "utf8", maxBuffer: 4000000 })
      if (run.status !== 0) throw Error(run.stderr)
      const proof = JSON.parse(run.stdout)
      if (proof.root !== digest) throw Error("wrong proof")
      const witnesses = w => ({ earlier: proof.hints[w].length, mr: proof.hints[w].filter(h => h.startsWith("-")).length })
      evidence.proof = { digest, total, counts: proof.counts, d: proof.d, ell: proof.ell, y: proof.y, pi: proof.pi,
        factorHelperRequested: Boolean(process.env.LOTBILL_FACTOR_HELPER), proverMs: Date.now() - started,
        witnesses: { 1024: witnesses(1024), 264: witnesses(264) } }
      const anchor = await greatest(starter)
      const v = instance(d, starter, anchor, proof, digest, total)
      // Forged instance: Begin cannot start in the Done phase.
      const forged = v.datum(constr(3))
      await reject("forged-done", starter, [spend.pubKey({ utxo: anchor }), read(root.utxo), read(d.pot), minting({ [v.token]: 1n }, constr(2, forged, ref(anchor))), asset(v.token, VERIFY_DEPOSIT, forged), await stamp()])
      // A token named after a different anchor is refused.
      const other = await greatest(bank)
      const misnamed = verifyToken(d.draw, other)
      await reject("verify-token-other-anchor", starter, [spend.pubKey({ utxo: anchor }), read(root.utxo), read(d.pot), minting({ [misnamed]: 1n }, constr(2, v.datum(constr(0, 0n, 0n)), ref(anchor))), asset(misnamed, VERIFY_DEPOSIT, v.datum(constr(0, 0n, 0n))), await stamp()])
      let state = await begin(d, v, "start")
      // Competing instances that can never finish (left for Discard).
      for (const r of rivals) {
        r.v = instance(d, r.a, await greatest(r.a), null, digest, total)
        r.state = await begin(d, r.v, "rival-start-" + r.a.name)
      }
      await reject("discard-while-open", bank, await discardParts(rivals[0].v, rivals[0].state, d, rivals[0].a.address, VERIFY_DEPOSIT))

      const exp = ([acc, bit, l, r, table]) => bit < 0 ? constr(3) : constr(2, form(acc), BigInt(bit), BigInt(l), BigInt(r), table ? C(table.map(form)) : none)
      let steps = 0
      const stepParts = async (n, hints, phase, units) => [spendScript(state, constr(2, C(0n, BigInt(n), hints)), units), read(d.pot), asset(v.token, VERIFY_DEPOSIT, v.datum(phase)), await stamp(d.close + d.delay)]
      async function checkStep(n, hints, phase) {
        const b = await build(bank, await stepParts(n, hints, phase, { mem: 4950000, steps: 3000000000 }))
        const u = await evaluate(b)
        return { ...u, size: b.tx.length / 2 + 104, n, hints, phase }
      }
      const fits = u => u.mem <= GUARD.mem && u.cpu <= GUARD.cpu && u.size <= GUARD.bytes
      async function commitStep(label, u, kind) {
        if (!fits(u)) throw Error("no feasible chunk")
        if (++steps > STEP_CEILING) throw Error("local verification ceiling of " + STEP_CEILING + " steps exceeded")
        const units = { mem: Math.ceil(u.mem * STEP_UNIT_MARGIN), steps: Math.ceil(u.cpu * STEP_UNIT_MARGIN) }
        const outputs = await post(label, bank, await build(bank, await stepParts(u.n, u.hints, u.phase, units)), { phase: kind })
        state = outputs[0]
      }
      for (const width of [1024, 264]) {
        const list = proof.hints[width].map(BigInt)
        const count = list.length
        const kind = width === 1024 ? 0 : 1
        const limit = count + 32
        const phase = at => at === limit ? (kind === 0 ? constr(1, 0n, 0n) : exp(proof.chunks[0].start)) : constr(kind, BigInt(Math.min(at, count)), BigInt(Math.max(0, at - count)))
        let i = 0
        while (i < limit) {
          let end = i, cost = 170000000
          while (end < limit) {
            const price = end >= count ? 286000000 : list[end] < 0 ? 300000000 : 10000000
            if (width === 1024 && cost + price > 2820000000) break
            cost += price
            end++
          }
          const probe = j => checkStep(Math.max(0, j - Math.max(i, count)), list.slice(i, j), phase(j))
          let u = await probe(end)
          while (!fits(u) && end > i + 1) { end--; u = await probe(end) }
          while (end < limit) {
            const next = await probe(end + 1)
            if (!fits(next)) break
            u = next
            end++
          }
          if (i === 0 && count > 0) {
            const bad = [...u.hints]
            bad[0] = 1n
            await reject("bad-factor-" + width, bank, await stepParts(u.n, bad, u.phase, { mem: 4950000, steps: 3000000000 }))
            await reject("skipped-counter-" + width, bank, await stepParts(u.n, u.hints.slice(1), u.phase, { mem: 4950000, steps: 3000000000 }))
          }
          await commitStep("prime-" + width + "-" + i + "-" + end, u, width === 1024 ? "disc" : "ell")
          i = end
        }
      }
      const op = ([out, hint]) => C(form(out), C(...hint.map(BigInt)))
      const expHints = chunk => [chunk.codes.map(BigInt), chunk.ops.map(op)]
      evidence.expSplits = []
      await runExpSteps(proof.chunks, {
        guard: GUARD,
        measure: chunk => { current = "exp-" + chunk.start[1] + "-" + chunk.out[1]; return checkStep(chunk.codes.length, expHints(chunk), exp(chunk.out)) },
        // Splitting is a devnet test-harness fallback; elsewhere an over-budget chunk fails as before.
        split: devnet ? proverSplit(resolve(here, "../vdf/prove_settle.py"), proof) : null,
        note: record => evidence.expSplits.push(record),
        commit: async (chunk, u) => {
        const hints = expHints(chunk)
        const [digits, ops] = hints
        if (chunk.start[1] === 264) {
          const invalid = structuredClone(hints)
          invalid[1][0].fields[1].fields[3] += 1n
          const units = { mem: 4950000, steps: 3000000000 }
          await reject("tampered-reduction", bank, await stepParts(u.n, invalid, u.phase, units))
          await reject("early-done", bank, await stepParts(u.n, hints, constr(3), units))
          const changed = structuredClone(hints)
          changed[0][0] = (changed[0][0] + 1n) % 9n
          await reject("wrong-digit", bank, await stepParts(u.n, changed, u.phase, units))
          await reject("missing-table", bank, await stepParts(u.n, [digits, ops.slice(1)], u.phase, units))
          const bad = structuredClone(u.phase)
          bad.fields[2] += 1n
          await reject("wrong-remainder", bank, await stepParts(u.n, hints, bad, units))
          // The checkpoint may change only its phase: a new starter is refused.
          const moved = [...await stepParts(u.n, hints, u.phase, units)]
          moved[2] = asset(v.token, VERIFY_DEPOSIT, C(...v.datum(u.phase).fields.slice(0, 9), asAddr(bank)))
          await reject("checkpoint-starter-changed", bank, moved)
        }
        if (chunk.start[1] < 264 && !evidence.log.some(x => x.label === "replaced-cached-table") && u.phase.alternative === 2) {
          const malicious = structuredClone(u.phase)
          malicious.fields[4].fields[0].reverse()
          await reject("replaced-cached-table", bank, await stepParts(u.n, hints, malicious, { mem: 4950000, steps: 3000000000 }))
        }
        await commitStep("exp-" + chunk.start[1] + "-" + chunk.out[1], u, "exp")
        },
      })
      const a = BigInt(proof.y[0]), b = BigInt(proof.y[1])
      const y = bytes(a, 65) + (b < 0 ? "01" : "00") + bytes(b < 0 ? -b : b, 65)
      const winner = BigInt("0x" + H(ascii("LOTBILL/v2/winner"), digest, y)) % BigInt(total)
      // The node holding the winning ticket and its position there (pre-order).
      const rs = BigInt(root.sold), ls = BigInt(d.tree[2].sold)
      const place = w => w < rs ? [1n, w] : w < rs + ls ? [2n, w - rs] : [3n, w - rs - ls]
      const settled = w => constr(1, w, BigInt(total), digest, y, ...place(w))
      const postPot = { ...d, status: settled(winner), nodes: C(3n), closed: 0 }
      const settle = [spendScript(d.pot), spendScript(state), read(root.utxo), minting({ [v.token]: -1n }, constr(3, ref(d.pot), ref(state))), potOutput(postPot), ada(starter.address, VERIFY_DEPOSIT), await stamp(d.close + d.delay)]
      await reject("wrong-winner", bank, [...settle.slice(0, 4), potOutput({ ...postPot, status: settled((winner + 1n) % BigInt(total)) }), ...settle.slice(5)])
      await reject("settle-deposit-to-operator", bank, [...settle.slice(0, 5), ada(bank.address, VERIFY_DEPOSIT), settle[6]])
      const [pot] = await send("settle", bank, settle)
      Object.assign(d, { ...postPot, pot })
      evidence.winner = Number(winner)
      evidence.verifySteps = steps
      evidence.starter = { address: starter.address, repaid: String(VERIFY_DEPOSIT) }
      // No second settlement or new instance once settled.
      const late = await greatest(bank)
      const again = instance(d, bank, late, proof, digest, total)
      await reject("begin-after-settle", bank, [spend.pubKey({ utxo: late }), read(root.utxo), read(d.pot), minting({ [again.token]: 1n }, constr(2, again.datum(constr(0, 0n, 0n)), ref(late))), asset(again.token, VERIFY_DEPOSIT, again.datum(constr(0, 0n, 0n))), await stamp()])
      // Discard a stale rival before the deadline, with the settled pot as evidence.
      const r0 = rivals[0]
      await reject("discard-to-operator", bank, await discardParts(r0.v, r0.state, d, bank.address, VERIFY_DEPOSIT))
      await reject("discard-short", bank, await discardParts(r0.v, r0.state, d, r0.a.address, VERIFY_DEPOSIT - 1n))
      await send("discard-after-settle", bank, await discardParts(r0.v, r0.state, d, r0.a.address, VERIFY_DEPOSIT))
      return Number(winner)
    }

    async function payout(d, index, bank, creator, rivals) {
      let offset = 0
      const win = d.sales.find(s => { offset += s.qty; return index < offset })
      const loser = d.sales.find(s => s !== win)
      const nodes = [d.tree[1], d.tree[2], d.tree[3]]
      const proceeds = proceedsOf(d)
      const deposits = nodes.reduce((n, v) => n + reserve(v), 0n)
      const burn = Object.fromEntries(nodes.map(v => [v.name, -1n]))
      const delegate = u => spendScript(u, C(), { mem: 290000, steps: 200000000 })
      const sweepAction = refs => minting(burn, constr(5, ref(d.pot), refs))
      const refs = nodes.map(v => ref(v.utxo))
      const swept = { ...d, closed: nodes.length }
      const tickets = d.sales.reduce((n, x) => n + x.qty, 0)
      const claimParts = async (s, pot, amount, to = s.a.address) => [
        spendScript(pot), spend.pubKey({ utxo: s.receipt }), guardKey(s.a),
        minting({ [s.name]: -1n }, constr(6, ref(pot), ref(s.receipt), s.name)),
        potOutput({ ...swept, status: constr(2, asAddr(s.a), BigInt(tickets)) }), ada(to, amount),
      ]
      console.log("waiting past the refund deadline to show a settled draw cannot refund")
      await after(d.close + d.delay + 2000)
      const node = d.tree[win.h]
      await reject("refund-settled-pot", win.a, [spendScript(node.utxo), spend.pubKey({ utxo: win.receipt }), guardKey(win.a), read(d.pot),
        minting({ [win.name]: -1n }, constr(7, ref(node.utxo), ref(win.receipt), win.name)),
        nodeOutput({ ...node, refunded: win.qty }), ada(win.a.address, BigInt(win.qty) * PRICE), await stamp()])
      await reject("claim-before-sweep", win.a, await claimParts(win, d.pot, SEED + proceeds))
      const parts = [delegate(d.pot), ...nodes.map(n => delegate(n.utxo)), sweepAction(refs), potOutput(swept), ada(creator.address, deposits)]
      await reject("sweep-proceeds-to-creator", bank, [...parts.slice(0, -2), potOutput({ ...swept, status: d.status, closed: 3, sales: [] }), ada(creator.address, deposits + proceeds)])
      const dup = [...parts]
      dup[4] = sweepAction([refs[0], refs[1], refs[1]])
      await reject("sweep-repeated-node", bank, dup)
      await reject("sweep-missing-node", bank, [delegate(d.pot), delegate(nodes[0].utxo), delegate(nodes[1].utxo), minting({ [nodes[0].name]: -1n, [nodes[1].name]: -1n }, constr(5, ref(d.pot), refs.slice(0, 2))), potOutput(swept), ada(creator.address, deposits - reserve(nodes[2]))])
      const out = await send("sweep", bank, parts)
      d.pot = out[0]
      Object.assign(d, { closed: nodes.length })
      // The unclaimed prize is not the creator's.
      await reject("reclaim-unclaimed-prize", bank, [spendScript(d.pot), minting({ [d.draw]: -1n }, constr(9, ref(d.pot))), ada(creator.address, POT)])
      await reject("losing-claim", loser.a, await claimParts(loser, d.pot, SEED + proceeds))
      await reject("diverted-prize", win.a, await claimParts(win, d.pot, SEED + proceeds, loser.a.address))
      await reject("short-prize", win.a, await claimParts(win, d.pot, SEED + proceeds - 1n))
      const [claimed] = await send("claim", win.a, await claimParts(win, d.pot, SEED + proceeds))
      d.pot = claimed
      d.status = constr(2, asAddr(win.a), BigInt(tickets))
      evidence.payout = { holder: win.a.address, receipt: win.name, seed: String(SEED), proceeds: String(proceeds), paid: String(SEED + proceeds), creatorReserves: String(deposits) }
      for (const s of d.sales.filter(s => s !== win)) {
        await send("burn-losing-" + s.h + "-" + s.a.name, s.a, [spend.pubKey({ utxo: s.receipt }), guardKey(s.a), read(d.pot), minting({ [s.name]: -1n }, constr(10, ref(s.receipt), s.name)), ada(s.a.address, 3000000n)])
      }
      await send("reclaim", bank, [spendScript(d.pot), minting({ [d.draw]: -1n }, constr(9, ref(d.pot))), ada(creator.address, POT)])
      // After the deadline and with the pot gone, the last stale instance is still retired to its starter.
      const r1 = rivals[1]
      await send("discard-after-reclaim", bank, await discardParts(r1.v, r1.state, null, r1.a.address, VERIFY_DEPOSIT))
    }

    current = "actors"
    // Roles: platform owns Settings; creator funds and opens both fixtures;
    // A and B are the designated buyers; C (starter) and D (cleaner) are
    // outside the buyer set and run proof, settlement and cleanup. One
    // funder pays every actor in a single transfer (two outputs each, the
    // smaller one for collateral).
    const funder = await actor("funder")
    const platform = await actor("platform"), admin = await actor("creator")
    const A = await actor("A"), B = await actor("B")
    const starter = await actor("C"), cleaner = await actor("D")
    const roles = { platform, creator: admin, A, B, C: starter, D: cleaner }
    buyerKeys = [A.key, B.key]
    evidence.actors = Object.fromEntries([funder, ...Object.values(roles)].map(a => [a.name, a.address]))
    const ADA = 1000000n
    const hashOf = label => resume.log.find(r => r.label === label && r.hash).hash
    if (resume) {
      // Same keys, same people: every address must equal the stopped run's.
      for (const [r, addr] of Object.entries(evidence.actors)) if (resume.actors[r] !== addr) throw Error("resume: actor " + r + " differs from the stopped run")
      evidence.resumedFrom = resume.log.filter(r => r.hash)
      for (const r of evidence.resumedFrom) note({ ...r, resumed: true })
    }
    if (resume) {
      // No new distribution: the actors hold what the stopped run gave them.
    } else if (devnet) {
      await faucet(funder, 10)
      await faucet(funder, FUNDER_MIN)
    }
    if (!resume) await untilFunded(funder, BigInt(FUNDER_MIN) * ADA)
    evidence.funderBefore = String(await lovelaceAt(funder))
    if (!resume) await send("distribute", funder, Object.entries(FUNDS).flatMap(([r, n]) => [ada(roles[r].address, BigInt(n - 5) * ADA), ada(roles[r].address, 5n * ADA)]))
    if (!resume) for (const [r, n] of Object.entries(FUNDS)) await untilFunded(roles[r], BigInt(n) * ADA)
    if (devnet && !resume) {
      // Devnet only, outside the distribution: the faucet gives verifier D the
      // worst-case fees of a full-length verification, so a valid but long
      // transcript cannot run D short. Preprod funding is unchanged.
      const headroom = verifierFeeHeadroom(await provider.fetchProtocolParameters())
      await faucet(roles.D, headroom)
      await untilFunded(roles.D, BigInt(FUNDS.D + headroom) * ADA)
      evidence.devnetVerifierTopup = headroom
    }

    current = "settings"
    const sInput = { provider, wallet: platform.wallet, network }
    let deployment
    if (!resume) {
      const launch = await launchSettings({ ...sInput, applyDelay: 0, params: DEFAULT_PARAMS })
      await launch.built.sign()
      const settingsHash = await provider.submitTx(launch.built.signedTx ?? launch.built.tx)
      for (let i = 0; i < pace.polls && !(await provider.fetchUTxOs(settingsHash).catch(() => [])).length; i++) await wait(pace.poll)
      deployment = launch.deployment
      note({ label: "settings-launch", hash: settingsHash })
    } else {
      // The same Settings instance: its seed is one of the launch's inputs,
      // and exactly one must reproduce the recorded policy, name and address.
      const io = await provider.get("txs/" + hashOf("settings-launch") + "/utxos")
      const found = io.inputs.filter(i => !i.collateral && !i.reference && i.address === platform.address)
        .map(i => ({ seedUtxo: { txHash: i.tx_hash, outputIndex: i.output_index }, authKeyHash: platform.key, applyDelay: 0 }))
        .filter(dep => { const r = settingsRefFor(dep, 0); return r.policyId === resume.settings.policy && r.tokenName === resume.settings.name && r.address === resume.settings.address })
      if (found.length !== 1) throw Error("resume: the Settings deployment is not reproduced")
      deployment = found[0]
    }
    const sref = settingsRefFor(deployment, 0)
    const settings = new ProtocolSettings({ ...sInput, deployment, proposeTtlMs: pace.proposeTtl })
    settingsUtxo = async () => (await provider.fetchAddressUTxOs(sref.address)).find(u => u.output.amount.some(x => x.unit === sref.policyId + sref.tokenName))
    if (resume) {
      if (!(await settingsUtxo())) throw Error("resume: Settings UTxO not found")
      const { state } = await settings.fetch()
      if (state.params.pauseNewDraws !== false) throw Error("resume: Settings is not in its unpaused starting state")
    }
    async function setPaused(paused) {
      const { built, applyAfter } = await settings.proposePaused(paused)
      await built.sign()
      await provider.submitTx(built.signedTx ?? built.tx)
      await after(applyAfter)
      for (let i = 0; ; i++) {
        try {
          const applied = await settings.apply()
          await applied.sign()
          const h = await provider.submitTx(applied.signedTx ?? applied.tx)
          for (let j = 0; j < pace.polls && !(await provider.fetchUTxOs(h).catch(() => [])).length; j++) await wait(pace.poll)
          note({ label: paused ? "settings-pause" : "settings-unpause", hash: h })
          return
        } catch (e) { if (i > 20) throw e; await wait(2000) }
      }
    }

    current = "seeds"
    // Two fixture seeds at the creator's key, reserved until their creation.
    let refundSeed, settleSeed
    if (!resume) {
      await send("fixture-seeds", admin, [ada(admin.address, 5000000n), ada(admin.address, 5000000n)])
      const seedHash = evidence.log.at(-1).hash
      const seedUtxos = (await provider.fetchUTxOs(seedHash)).filter(u => u.input.outputIndex < 2).sort((u, v) => u.input.outputIndex - v.input.outputIndex)
      if (seedUtxos.length !== 2 || seedUtxos.some(u => u.output.address !== admin.address)) throw Error("fixture seeds not found")
      for (const u of seedUtxos) reserved.add(key(u))
      const flat = (await builder.readPayer({ changeAddress: admin.address, utxos: seedUtxos })).utxos
      ;[refundSeed, settleSeed] = [0, 1].map(i => flat.find(u => u.txHash === seedHash && u.outputIndex === i))
    } else {
      // The refund seed was spent by the refund fixture's creation; the settle
      // seed must still be the creator's, unspent, 5 tADA and nothing else.
      if (resume.seeds.refund.split("#")[0] !== hashOf("fixture-seeds")) throw Error("resume: seeds are not the recorded seed transaction")
      const mine = await provider.fetchAddressUTxOs(admin.address)
      if (mine.some(u => key(u) === resume.seeds.refund)) throw Error("resume: the refund seed is unspent")
      const settleU = mine.find(u => key(u) === resume.seeds.settle)
      if (!settleU || settleU.output.amount.length !== 1 || settleU.output.amount[0].quantity !== "5000000") throw Error("resume: the settle seed is not unspent at the creator")
      const io = await provider.get("txs/" + hashOf("timeout-create") + "/utxos")
      if (!io.inputs.some(i => i.tx_hash + "#" + i.output_index === resume.seeds.refund && !i.collateral && !i.reference)) throw Error("resume: the refund seed was not spent by the refund fixture's creation")
      reserved.add(key(settleU))
      const [h, i] = resume.seeds.refund.split("#")
      refundSeed = { txHash: h, outputIndex: Number(i) }
      settleSeed = toUtxo(settleU)
    }

    current = "apply"
    const fixtures = [C(ref(refundSeed), BigInt(cfg.refundDelay)), C(ref(settleSeed), BigInt(cfg.settleDelay))]
    let bp = plutus
    for (const param of [fixtures, admin.key, buyerKeys, sref.policyId, sref.tokenName]) bp = applyParam(bp, "demo_gate", "demo_gate", serializeData(param))
    const gate = bp.validators.find(v => v.title === GATE)
    gateHash = gate.hash
    gateCode = applyCborEncoding(gate.compiledCode)
    bp = applyParam(bp, "lotbill_demo", "lotbill_demo", serializeData(C(gateHash, BigInt(cfg.magic), BigInt(cfg.sale), BigInt(cfg.refundDelay), BigInt(cfg.settleDelay))))
    script = bp.validators.find(v => v.title === TITLE)
    p = script.hash
    code = applyCborEncoding(script.compiledCode)
    address = serializePlutusScript({ code, version: "V3" }, undefined, 0).address
    if (resume && (p !== resume.policy || gateHash !== resume.gate || script.compiledCode.length / 2 !== resume.scriptBytes || gate.compiledCode.length / 2 !== resume.gateBytes || admin.key !== resume.creator || JSON.stringify(buyerKeys) !== JSON.stringify(resume.buyers))) {
      throw Error("resume: the applied scripts differ from the deployed identity")
    }
    Object.assign(evidence, { policy: p, scriptBytes: script.compiledCode.length / 2, gate: gateHash, gateBytes: gate.compiledCode.length / 2, settings: { policy: sref.policyId, name: sref.tokenName, address: sref.address }, seeds: { refund: key(refundSeed), settle: key(settleSeed) }, buyers: buyerKeys, creator: admin.key })

    current = "reference"
    let timeout
    if (!resume) {
      const [refOut] = await send("reference", admin, [output({ address: admin.address, value: { lovelace: 75000000n }, scriptRef: { code, version: "V3" } })])
      reference = refOut

      // ---- Refund fixture. Settings is paused after creation: exits still work. ----
      timeout = await create(admin, refundSeed, true)
      await buy(timeout, A, 1, 1)
      await buy(timeout, starter, 1, 1, { label: "buy-by-non-buyer" })
      await buy(timeout, A, 1, 1, { outsider: cleaner, label: "buy-with-outsider-input" })
    } else {
      // The same reference script UTxO, unspent at the creator, holding exactly this script.
      const refU = (await provider.fetchAddressUTxOs(admin.address)).find(u => key(u) === hashOf("reference") + "#0")
      if (!refU || !refU.output.scriptRef || !refU.output.scriptRef.includes(script.compiledCode)) throw Error("resume: the reference script UTxO is not unspent with this script")
      reference = toUtxo(refU)
      timeout = await reconstructRefundFixture()
      // Time-barred: the refund fixture's sale is closed, so its buyer-gate
      // checks cannot be run now. They run on the settle fixture's open sale.
      for (const label of ["buy-by-non-buyer", "buy-with-outsider-input"]) {
        note({ label, notRun: "time-barred on the refund fixture: its sale closed at " + new Date(timeout.close).toISOString() + "; run on the settle fixture instead" })
      }
      if (preflight) {
        // Read-only: build and evaluate, never sign or submit.
        const now = await tip()
        const { a, receipt, name } = timeout.sales[0]
        const n = timeout.tree[1]
        const opens = timeout.close + timeout.delay
        const pf = evidence.preflight = { chainTime: new Date(now).toISOString(), saleClosed: new Date(timeout.close).toISOString(), refundCloseReclaimOpen: new Date(opens).toISOString() }
        // Negative control: before the window an early refund, after it a
        // refund one lovelace short; either must be a validator rejection.
        const control = now - 2000 < opens ? "early-refund" : "short-refund"
        const controlParts = [spendScript(n.utxo), spend.pubKey({ utxo: receipt }), guardKey(a), read(timeout.pot), minting({ [name]: -1n }, constr(7, ref(n.utxo), ref(receipt), name)), nodeOutput({ ...n, refunded: 1 }), ada(a.address, control === "short-refund" ? PRICE - 1n : PRICE), await stamp()]
        try { await evaluate(await build(a, controlParts)); throw Error("preflight: negative control " + control + " was accepted") } catch (e) {
          if (!(e instanceof ScriptRejected)) throw e
          pf.negativeControl = { [control]: "rejected by the validator (v6 3010/3012)" }
        }
        if (now - 2000 < opens) pf.refund = "not yet open"
        else {
          const b = await build(a, [spendScript(n.utxo), spend.pubKey({ utxo: receipt }), guardKey(a), read(timeout.pot), minting({ [name]: -1n }, constr(7, ref(n.utxo), ref(receipt), name)), nodeOutput({ ...n, refunded: 1 }), ada(a.address, PRICE), await stamp()])
          const r = await evaluate(b)
          pf.refund = { evaluated: "accepted", mem: r.mem, cpu: r.cpu, bytes: b.tx.length / 2, validFrom: "now - 2 s", pays: a.address + " " + PRICE }
        }
        const c = await createParts(admin, settleSeed, false)
        const b = await build(admin, c.parts)
        const r = await evaluate(b)
        pf.settleCreate = { evaluated: "accepted", mem: r.mem, cpu: r.cpu, bytes: b.tx.length / 2, close: new Date(c.d.close).toISOString(), settleDeadline: new Date(c.d.close + cfg.settleDelay).toISOString(), seed: key(settleSeed) }
        evidence.complete = false
        return evidence
      }
    }
    await setPaused(true)
    // While paused, the settle fixture cannot be created (the gate reads Settings).
    const paused = await createParts(admin, settleSeed, false)
    await reject("create-while-settings-paused", admin, paused.parts)
    await expired(timeout, admin)
    await setPaused(false)

    // ---- Settle fixture. ----
    const noGate = await createParts(admin, settleSeed, false, { noGate: true })
    await reject("create-without-gate-mint", admin, noGate.parts)
    const draw2 = txid(settleSeed).slice(0, 48)
    // Another buyer set in the terms: the gate refuses it.
    const wrongBuyers = await createParts(admin, settleSeed, false, { t: C(draw2, asAddr(admin), PRICE, BigInt((await tip()) + pace.settleClose), SEED, POT, NODE, REWARD, 1024n, BigInt(cfg.settleDelay), [A.key, starter.key]) })
    await reject("create-other-buyer-set", admin, wrongBuyers.parts)
    const d = await create(admin, settleSeed, false)
    if (resume) {
      // The buyer-gate checks, during this fixture's open sale.
      await buy(d, starter, 1, 1, { label: "buy-by-non-buyer", on: "settle" })
      await buy(d, A, 1, 1, { outsider: cleaner, label: "buy-with-outsider-input", on: "settle" })
    }
    await buy(d, A, 1, 2)
    await buy(d, B, 2, 1)
    await buy(d, B, 3, 1)
    evidence.sales = d.sales.map(s => ({ holder: s.a.address, receipt: s.name, h: s.h, qty: s.qty, funding: s.funding.txHash + "#" + s.funding.outputIndex }))
    for (const h of [2, 3, 1]) await merge(d, h, cleaner)
    const rivals = [{ a: A }, { a: B }]
    const index = await verify(d, cleaner, starter, rivals)
    await payout(d, index, cleaner, admin, rivals)
    // Measured spend: what each actor holds at the end against what it was given.
    evidence.balancesAfter = {}
    for (const [r, a] of Object.entries({ funder, ...roles })) evidence.balancesAfter[r] = String(await lovelaceAt(a))
    evidence.complete = true
    return evidence
  } catch (e) {
    if (e instanceof StopRequested) {
      evidence.stoppedAfter = e.message
      return evidence
    }
    evidence.failedAt = current
    evidence.error = scrub(describe(e)).slice(0, 1500)
    throw Object.assign(Error(evidence.error), { evidence })
  } finally {
    ws?.close()
    if (devnet && !givenKeys) rmSync(keysDir, { recursive: true, force: true })
  }
}
