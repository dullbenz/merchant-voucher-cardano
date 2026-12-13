// TEST-ONLY, DEVNET-ONLY replay of the bounded settle design (spec/settle.md,
// "Bounded devnet replay"). It refuses to run unless the endpoints are local
// and the chain is a Yaci testnet with network magic 42. Every wallet is a
// throwaway devnet wallet funded by the local faucet; the V4 CLI test removes its temporary key and journal on exit.
//
// One run: a timeout draw (refund path) and a settle draw with a real paid
// winner, plus dry-evaluated (never submitted) invalid transitions. Returns
// the evidence: per-transaction hashes, fees, execution units and sizes.
import { faucetTurn, topupOnTestChain } from "./test-faucet.mjs"
import { tmpdir } from "node:os"
import { discover, WINDOW } from "./seal-poller.mjs"
import { readFileSync, mkdtempSync, rmSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { createInterface } from "node:readline"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"
import { blake2b } from "@meshsdk/core-cst"
import { runExpSteps, proverSplit } from "./exp-steps.mjs"
import { MeshWallet, toUtxo, TxBuilder, YaciProvider, customNetwork, serializePlutusScript, applyCborEncoding, serializeData, deserializeAddress, spend, mint, guard, referenceInput, output, validity } from "@meshsdk/core"

const here = dirname(fileURLToPath(import.meta.url))
const TITLE = "lotbill_settle.lotbill_settle.spend"
export const SETTLE_DELAY = 900000 // labelled test deadline (spec/settle.md)
export const SHORT_DELAY = 30000
const VERIFY_DEPOSIT = 12000000n
const PRICE = 5000000n, SEED = 3000000n, POT = 8000000n, NODE = 3000000n, REWARD = 2000000n
// Local guard inside the project ceilings (4.95 M memory, 3 B CPU, 16,384 bytes).
const GUARD = { mem: 4720000, cpu: 2820000000, bytes: 15400 }
const STEP_CEILING = 40 // local demo ceiling for VerifySteps (50-transaction fallback)

function describe(e) {
  if (e instanceof Error) return e.message
  try { return JSON.stringify(e).slice(0, 600) } catch { return String(e) }
}

function localUrl(raw, name) {
  const u = new URL(raw)
  if (!["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) throw Error(name + " must be a local devnet endpoint")
  return raw
}

export async function runSettleReplay({ indexerUrl, adminUrl, ogmiosUrl, blueprint, seal = false, onRow = () => {} }) {
  localUrl(indexerUrl, "INDEXER_URL")
  localUrl(adminUrl, "YACI_ADMIN_URL")
  localUrl(ogmiosUrl.replace(/^ws/, "http"), "OGMIOS_URL")
  const provider = new YaciProvider(indexerUrl, adminUrl)
  const block = await provider.get("blocks/latest")
  const start = Number(block.time) * 1000 - 1000 * Number(block.slot)
  const network = customNetwork({ name: "devnet", magic: 42, systemStart: start, slotLengthMs: 1000, epochLength: 432000 })
  const title = seal ? "lotbill_seal.lotbill_seal.spend" : TITLE
  const script = JSON.parse(readFileSync(blueprint)).validators.find(v => v.title === title)
  if (!script) throw Error("blueprint has no " + title + "; run the on-chain build")
  const code = applyCborEncoding(script.compiledCode)
  const p = script.hash
  const address = serializePlutusScript({ code, version: "V3" }, undefined, 0).address
  const builder = new TxBuilder({ provider, network, evaluator: null })
  const ws = new WebSocket(ogmiosUrl)
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail })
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
  const evidence = { policy: p, scriptBytes: script.compiledCode.length / 2, iterations: 1024, networkMagic: 42, settleDelay: SETTLE_DELAY, log: [] }
  let sealDir
  let current = "start"
  try {
    // Chain identity: an isolated Yaci testnet, never a public network.
    const genesis = await rpc("queryNetwork/genesisConfiguration", { era: "shelley" })
    if (genesis.network !== "testnet" || genesis.networkMagic !== 42 || Date.parse(genesis.startTime) !== start) throw Error("expected the isolated Yaci devnet (testnet, magic 42)")
    const limits = await rpc("queryLedgerState/protocolParameters", {})
    if (limits.version.major !== 11 || limits.maxTransactionSize.bytes !== 16384) throw Error("unexpected local protocol parameters")
    evidence.chain = { magic: genesis.networkMagic, network: genesis.network, startTime: genesis.startTime, protocol: limits.version.major }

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
    const note = row => { evidence.log.push(row); onRow(row) }
    let reference

    async function actor(name, funds) {
      const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew() } })
      await wallet.init()
      const addr = await wallet.getChangeAddress()
      const parsed = deserializeAddress(addr)
      const a = { name, address: addr, wallet, key: parsed.pubKeyHash, stake: parsed.stakeCredentialHash }
      if (!a.key || !a.stake) throw Error("base address required")
      // The faucet refuses concurrent top-ups (other devnet tests share it): retry, bounded.
      for (const amount of ["10", funds]) {
        for (let attempt = 0; ; attempt++) {
          try { await topupOnTestChain(provider, addr, amount); break } catch (e) {
            if (attempt >= 10) throw Error("faucet top-up failed: " + describe(e))
            await wait(2000 + 500 * attempt)
          }
        }
      }
      for (let i = 0; i < 60; i++) {
        if ((await provider.fetchAddressUTxOs(addr)).length >= 2) return a
        await wait(1000)
      }
      throw Error("faucet timeout")
    }
    const getPayer = async a => ({ changeAddress: a.address, utxos: (await provider.fetchAddressUTxOs(a.address)).filter(u => !u.output.scriptRef) })
    const greatest = async a => {
      const payer = await builder.readPayer(await getPayer(a))
      return [...payer.utxos].filter(u => Object.keys(u.value).length === 1).sort((u, v) => Number(v.value.lovelace - u.value.lovelace))[0]
    }
    const stamp = async deadline => {
      const now = await tip()
      return validity({ from: now - 2000, until: Math.min(deadline ?? now + 90000, now + 90000) })
    }
    const minting = (assets, action) => mint.plutus({ script: { reference }, policyId: p, assets, redeemer: { data: data(action), exUnits: { mem: 3450000, steps: 2000000000 } } })
    const spendScript = (utxo, action = C(), units = { mem: 420000, steps: 240000000 }) => spend.plutus({ utxo, script: { reference }, redeemer: { data: data(action), exUnits: units } })
    const read = utxo => referenceInput({ utxo })
    const guardKey = a => guard.pubKey({ address: a.address })
    const build = async (a, parts) => builder.build(parts, { payer: await getPayer(a) })
    async function evaluate(b) {
      if (!b.redeemers.length) return { mem: 0, cpu: 0 }
      const results = await rpc("evaluateTransaction", { transaction: { cbor: b.signedTx ?? b.tx } })
      if (results.length !== b.redeemers.length) throw Error("missing execution budget")
      return { mem: results.reduce((s, r) => s + r.budget.memory, 0), cpu: results.reduce((s, r) => s + r.budget.cpu, 0) }
    }
    // An invalid transition: built and evaluated by the node's Ogmios, never submitted.
    async function reject(label, a, parts) {
      current = label
      const b = await build(a, parts)
      try { await evaluate(b) } catch (e) {
        if (!e.message.includes('"code":3012')) throw e
        note({ label, evalRejected: true })
        return
      }
      throw Error("invalid transition accepted: " + label)
    }
    async function post(label, a, b, extra = {}) {
      current = label
      await b.sign({ signers: a.wallet })
      const { mem, cpu } = await evaluate(b)
      const size = b.signedTx.length / 2
      const row = { label, hash: b.txHash, mem, cpu, bytes: size, declaredMem: Number(b.exUnits.mem), declaredCpu: Number(b.exUnits.steps), redeemers: b.redeemers.length, fee: Number(b.fee), ...extra }
      if (mem > row.declaredMem || cpu > row.declaredCpu || size > 16384 || row.declaredMem > 4950000 || row.declaredCpu > 3000000000) throw Error("budget " + JSON.stringify(row))
      const hash = await provider.submitTx(b.signedTx)
      if (hash !== b.txHash) throw Error("submitted hash mismatch")
      for (let i = 0; i < 65; i++) {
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
        await wait(800)
      }
      throw Error("unconfirmed " + hash)
    }
    const send = async (label, a, parts, extra) => { current = label; return post(label, a, await build(a, parts), extra) }

    function reserve(n) {
      if (n.split) return NODE
      const leaves = n.h === 1 ? 512n : 256n
      return NODE * (leaves * 2n - 1n) + REWARD * (leaves - 1n)
    }
    const proceedsOf = d => PRICE * BigInt(d.sales.reduce((n, s) => n + s.qty, 0))
    const open = C()
    const potData = d => C(d.t, d.status, d.nodes ?? none, BigInt(d.closed ?? 0))
    const potValue = d => d.status.alternative === 2 ? POT : POT + SEED + (d.status.alternative === 1 && d.closed ? proceedsOf(d) : 0n)
    const potOutput = d => asset(d.draw, potValue(d), potData(d))
    const nodeData = n => C(n.d.t, BigInt(n.h), BigInt(n.sold), BigInt(n.refunded), n.acc, bool(n.split), n.merged ?? none)
    const nodeOutput = n => asset(n.name, reserve(n) + PRICE * BigInt(n.sold - n.refunded), nodeData(n))
    const newNode = (d, h) => {
      const name = d.draw + bytes(h, 2)
      return { d, name, h, sold: 0, refunded: 0, split: false, acc: H(ascii("LOTBILL/v2/node0"), bytes(42, 4), p, d.draw, bytes(h, 2)) }
    }

    async function create(bank, short) {
      const seed = await greatest(bank)
      const draw = txid(seed).slice(0, 48)
      const now = await tip()
      const delay = short ? SHORT_DELAY : SETTLE_DELAY
      const close = now + (short ? 30000 : 65000)
      const t = C(draw, asAddr(bank), PRICE, BigInt(close), SEED, POT, NODE, REWARD, 1024n, BigInt(delay))
      const d = { draw, close, delay, t, status: open, tree: {}, sales: [], name: short ? "timeout" : "settle" }
      const n = newNode(d, 1)
      d.tree[1] = n
      const out = await send(d.name + "-create", bank, [spend.pubKey({ utxo: seed }), guardKey(bank), minting({ [draw]: 1n, [n.name]: 1n }, C(t, ref(seed))), potOutput(d), nodeOutput(n), await stamp(close - 1000)])
      d.pot = out[0]
      n.utxo = out[1]
      return d
    }
    async function order(d, a, qty) {
      const nonce = randomBytes(32).toString("hex")
      const datum = C(d.t, asAddr(a), BigInt(qty), nonce)
      const [utxo] = await send(d.name + "-order-" + a.name, a, [output({ address, value: { lovelace: PRICE * BigInt(qty) + 3000000n }, datum: inline(datum) })])
      return { utxo, a, qty, nonce }
    }
    async function fill(d, o, h, bank) {
      const n = d.tree[h]
      const name = n.name + bytes(n.sold, 3) + bytes(o.qty, 3)
      const acc = H(n.acc, name, o.utxo.txHash, bytes(o.utxo.outputIndex, 4))
      const next = { ...n, sold: n.sold + o.qty, acc }
      const tokens = { [name]: 1n }
      const more = []
      if (o.qty === 2 && !n.split) {
        next.split = true
        for (const child of [2, 3]) {
          const x = newNode(d, child)
          d.tree[child] = x
          tokens[x.name] = 1n
          more.push(nodeOutput(x))
        }
      }
      const action = constr(1, ref(o.utxo), ref(n.utxo))
      const parts = [spendScript(n.utxo), spendScript(o.utxo), minting(tokens, action), nodeOutput(next), output({ address: o.a.address, value: tagged(name, 3000000n) }), ...more, await stamp(d.close - 1000)]
      if (o.qty === 2) {
        const invalid = [...parts]
        invalid[3] = nodeOutput({ ...next, acc: n.acc })
        await reject("wrong-accumulator", bank, invalid)
        const unsplit = [...parts]
        unsplit[3] = nodeOutput({ ...next, split: false })
        await reject("split-node-recreated-unsplit", bank, unsplit)
      }
      const out = await send(d.name + "-fill-" + h, bank, parts)
      next.utxo = out[0]
      d.tree[h] = next
      if (more.length) { d.tree[2].utxo = out[2]; d.tree[3].utxo = out[3] }
      d.sales.push({ a: o.a, name, receipt: out[1], qty: o.qty, h, nonce: o.nonce, order: o.utxo })
    }
    function sealEnvironment(extra) {
      return {
        PATH: process.env.PATH, HOME: process.env.HOME, INDEXER_URL: indexerUrl, OGMIOS_URL: ogmiosUrl,
        LOTBILL_SEAL_NETWORK: "yaci-42", LOTBILL_SEAL_STATE_DIR: sealDir,
        LOTBILL_SEAL_KEY_FILE: resolve(sealDir, "words"), ...extra,
      }
    }

    function sealCommand(args, extra, draw) {
      const env = sealEnvironment(extra)
      const run = spawnSync("npm", ["run", "--silent", ...args], {
        env, cwd: resolve(here, ".."), timeout: draw ? 15000 : 180000, encoding: "utf8",
      })
      // Accept only structured status. Never attach raw child output.
      const rows = ((run.stdout ?? "") + "\n" + (run.stderr ?? "")).trim().split("\n")
        .filter(l => l.startsWith("{")).map(l => JSON.parse(l))
      const row = rows.find(r => r.draw === draw)
      if (run.status !== 0 || !row) {
        const error = row?.reason ?? rows[0]?.status ?? "unavailable"
        throw Error("poller " + (/^[a-zA-Z0-9/-]+$/.test(error) ? error : "failed"))
      }
      return row
    }

    // Start the real long-running service before close on the refund fixture.
    async function watchWindow(d, ref) {
      const child = spawn(process.execPath, ["src/seal-poller.mjs", "--submit"], {
        env: sealEnvironment(ref), cwd: resolve(here, ".."), timeout: 65000, stdio: ["ignore", "pipe", "ignore"],
      })
      let idleScans = 0
      try {
        for await (const line of createInterface({ input: child.stdout })) {
          const row = JSON.parse(line)
          if (row.status === "idle") idleScans++
          if (row.status === "error" || row.status === "uncertain") throw Error("poller failed in continuous mode")
          if (row.draw === d.draw && row.status === "submitted") return { ...row, idleScans }
        }
        throw Error("poller missed seal window")
      } finally {
        child.kill()
      }
    }

    // Only the optional V4 replay exercises the app's actual CLI. It never
    // passes the mnemonic on a command line, in the environment or in evidence.
    async function contributions(d, participant) {
      async function recordSlots(label, hash) {
        const tx = await provider.get("txs/" + hash)
        // The fixture has one-second slots and aligns close to a slot.
        // Inclusion may be later than the first valid slot.
        const closeSlot = (d.close - start) / 1000
        const included = Number(tx.slot)
        evidence.sealSlots ??= {}
        evidence.sealSlots[label] = {
          hash, closeSlot, included, lag: included - closeSlot,
          lower: Number(tx.validity_interval_start), upper: Number(tx.ttl),
        }
      }
      const n = d.tree[1]
      current = d.name + "-contributions"
      const ref = { LOTBILL_SEAL_REFERENCE: reference.txHash + "#" + reference.outputIndex }
      const cli = submit => sealCommand(["poller", "--", "--once", ...(submit ? ["--submit"] : [])], ref, d.draw)
      if (participant) {
        await after(d.close)
        if (cli(false).status !== "eligible") throw Error("dry-run did not discover the draw")
        const nonce = randomBytes(32).toString("hex")
        const updated = { ...n, acc: H(ascii("LOTBILL/v4/contribution"), n.acc, nonce) }
        const parts = [spendScript(n.utxo, constr(4, nonce), { mem: 1500000, steps: 900000000 }), nodeOutput(updated)]
        await reject("contribute-too-early", participant, [...parts, validity({ from: d.close - 1000, until: d.close })])
        await reject("contribute-too-late", participant, [...parts, validity({ from: d.close + WINDOW, until: d.close + WINDOW + 1000 })])
        const [u] = await send("participant", participant, [...parts, validity({ from: d.close, until: d.close + WINDOW })])
        await recordSlots("participant", u.txHash)
        Object.assign(n, { utxo: u, acc: updated.acc })
      }
      const before = n.acc
      const app = participant ? cli(true) : await watchWindow(d, ref)
      if (app.status !== "submitted") throw Error("no new app contribution")
      let result
      for (let i = 0; i < 25; i++) {
        await wait(600)
        const live = await provider.fetchAddressUTxOs(address)
        result = discover(live, address, await tip()).find(r => r.draw === d.draw && r.utxo.input.txHash === app.hash)
        if (result) break
      }
      if (!result || result.acc === before) throw Error("no changed, authenticated accumulator")
      const repeat = cli(true)
      if (repeat.status !== "confirmed" || repeat.hash !== app.hash) throw Error("unsafe poller restart")
      Object.assign(n, { utxo: toUtxo(result.utxo), acc: result.acc, beforeApp: before })
      await recordSlots(d.name + "-app", app.hash)
      note({ label: d.name + "-app", ...app, before, after: n.acc, restart: repeat.status })
    }

    async function merge(d, h, bank) {
      const n = d.tree[h]
      const l = d.tree[2], r = d.tree[3]
      const part = x => n.split ? x.digest + bytes(x.sold, 4) : "00".repeat(36)
      const nodeHash = acc => H(ascii("LOTBILL/v2/node"), bytes(h, 2), acc, bytes(n.sold, 4), part(l), part(r))
      const digest = nodeHash(n.acc)
      if (seal && h === 1) n.withoutApp = nodeHash(n.beforeApp)
      const merged = C(C(BigInt(n.split ? l.sold : 0), BigInt(n.split ? r.sold : 0), n.split ? 3n : 1n, digest))
      const m = { ...n, digest, merged }
      const inputs = n.split ? [read(l.utxo), read(r.utxo)] : []
      await after(d.close + (seal ? WINDOW : 0) + 2000)
      const [utxo] = await send(d.name + "-merge-" + h, bank, [spendScript(n.utxo, constr(1), { mem: 2600000, steps: 1700000000 }), ...inputs, nodeOutput(m), await stamp()])
      d.tree[h] = { ...m, utxo }
    }

    // ---- Timeout draw: never verified; refunds open at its deadline. ----
    async function expired(d, bank) {
      const { a, receipt, name } = d.sales[0]
      const n = d.tree[1], updated = { ...n, refunded: 1 }
      const parts = [spendScript(n.utxo), spend.pubKey({ utxo: receipt }), guardKey(a), read(d.pot), minting({ [name]: -1n }, constr(7, ref(n.utxo), ref(receipt), name)), nodeOutput(updated), ada(a.address, PRICE)]
      await reject("early-refund", a, [...parts, await stamp()])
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
      const digest = H(ascii("LOTBILL/v2/transcript"), bytes(42, 4), p, d.draw, root.digest, bytes(total, 4))
      // The prover inherits this environment: LOTBILL_FACTOR_HELPER (an absolute
      // path to a reviewed local build) opts in to factor witnesses; unset is the default.
      function prove(transcript) {
        const run = spawnSync("python3", ["-B", resolve(here, "../vdf/prove_settle.py"), transcript], { encoding: "utf8", maxBuffer: 4000000 })
        if (run.status !== 0) throw Error(run.stderr)
        const result = JSON.parse(run.stdout)
        if (result.root !== transcript) throw Error("wrong proof")
        return result
      }
      const started = Date.now()
      const proof = prove(digest)
      const witnesses = w => ({ earlier: proof.hints[w].length, mr: proof.hints[w].filter(h => h.startsWith("-")).length })
      evidence.proof = { digest, total, counts: proof.counts, d: proof.d, ell: proof.ell, y: proof.y, pi: proof.pi,
        factorHelperRequested: Boolean(process.env.LOTBILL_FACTOR_HELPER), proverMs: Date.now() - started,
        witnesses: { 1024: witnesses(1024), 264: witnesses(264) } }
      const anchor = await greatest(starter)
      const v = instance(d, starter, anchor, proof, digest, total)
      if (seal) {
        const without = H(ascii("LOTBILL/v2/transcript"), bytes(42, 4), p, d.draw, root.withoutApp, bytes(total, 4))
        evidence.proof.withoutApp = without
        evidence.binding = {
          draw: d.draw, sold: root.sold,
          children: [2, 3].map(h => ({ digest: d.tree[h].digest, sold: d.tree[h].sold })),
        }
        // Same starter, anchor, token, ticket count and live references as
        // the accepted Begin. Check both stale metadata and a proof computed
        // in full for the actual accumulator preceding the app transaction.
        async function rejectOldRoot(label, pf) {
          const first = instance(d, starter, anchor, pf, without, total).datum(constr(0, 0n, 0n))
          await reject(label, starter, [
            spend.pubKey({ utxo: anchor }), read(root.utxo), read(d.pot),
            minting({ [v.token]: 1n }, constr(2, first, ref(anchor))), asset(v.token, VERIFY_DEPOSIT, first), await stamp(),
          ])
        }
        await rejectOldRoot("begin-omits-app", proof)
        const old = prove(without)
        evidence.oldProof = { root: old.root, d: old.d, ell: old.ell, y: old.y, pi: old.pi, counts: old.counts }
        await rejectOldRoot("begin-old-proof", old)
      }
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
        const units = { mem: Math.ceil(u.mem * 1.02), steps: Math.ceil(u.cpu * 1.02) }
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
        split: proverSplit(resolve(here, "../vdf/prove_settle.py"), proof),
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

    async function payout(d, index, bank, rivals) {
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
      const parts = [delegate(d.pot), ...nodes.map(n => delegate(n.utxo)), sweepAction(refs), potOutput(swept), ada(bank.address, deposits)]
      await reject("sweep-proceeds-to-creator", bank, [...parts.slice(0, -2), potOutput({ ...swept, status: d.status, closed: 3, sales: [] }), ada(bank.address, deposits + proceeds)])
      const dup = [...parts]
      dup[4] = sweepAction([refs[0], refs[1], refs[1]])
      await reject("sweep-repeated-node", bank, dup)
      await reject("sweep-missing-node", bank, [delegate(d.pot), delegate(nodes[0].utxo), delegate(nodes[1].utxo), minting({ [nodes[0].name]: -1n, [nodes[1].name]: -1n }, constr(5, ref(d.pot), refs.slice(0, 2))), potOutput(swept), ada(bank.address, deposits - reserve(nodes[2]))])
      const out = await send("sweep", bank, parts)
      d.pot = out[0]
      Object.assign(d, { closed: nodes.length })
      // The unclaimed prize is not the creator's.
      await reject("reclaim-unclaimed-prize", bank, [spendScript(d.pot), minting({ [d.draw]: -1n }, constr(9, ref(d.pot))), ada(bank.address, POT)])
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
      await send("reclaim", bank, [spendScript(d.pot), minting({ [d.draw]: -1n }, constr(9, ref(d.pot))), ada(bank.address, POT)])
      // After the deadline and with the pot gone, the last stale instance is still retired to its starter.
      const r1 = rivals[1]
      await send("discard-after-reclaim", bank, await discardParts(r1.v, r1.state, null, r1.a.address, VERIFY_DEPOSIT))
    }

    current = "actors"
    const admin = await actor("creator", "12000")
    const buyers = []
    for (const name of ["A", "B", "C"]) buyers.push(await actor(name, "200"))
    current = "reference"
    if (seal) {
      sealDir = mkdtempSync(resolve(tmpdir(), "lotbill-v4-"))
      const published = await faucetTurn(() => sealCommand(["poller:bootstrap", "--", "--init"], { YACI_ADMIN_URL: adminUrl }))
      if (published.status !== "ready") throw Error("bootstrap failed")
      const [hash] = published.LOTBILL_SEAL_REFERENCE.split("#")
      const [refOut] = await provider.fetchUTxOs(hash, 0)
      if (refOut.output.scriptHash !== p) throw Error("wrong bootstrap script")
      reference = toUtxo(refOut)
      note({ label: "reference", hash, bytes: published.bytes, fee: published.fee })
    } else {
      const [refOut] = await send("reference", admin, [output({ address: admin.address, value: { lovelace: 85000000n }, scriptRef: { code, version: "V3" } })])
      reference = refOut
    }
    const timeout = await create(admin, true)
    const refundOrder = await order(timeout, buyers[0], 1)
    await fill(timeout, refundOrder, 1, admin)
    if (seal) await contributions(timeout)
    await expired(timeout, admin)
    const d = await create(admin, false)
    for (let i = 0; i < 3; i++) {
      const o = await order(d, buyers[i], i === 0 ? 2 : 1)
      await fill(d, o, i + 1, admin)
    }
    evidence.sales = d.sales.map(s => ({ holder: s.a.address, receipt: s.name, h: s.h, qty: s.qty, nonce: s.nonce, order: s.order.txHash + "#" + s.order.outputIndex }))
    if (seal) await contributions(d, buyers[0])
    for (const h of [2, 3, 1]) await merge(d, h, admin)
    const rivals = [{ a: buyers[0] }, { a: buyers[1] }]
    const index = await verify(d, admin, buyers[2], rivals)
    await payout(d, index, admin, rivals)
    evidence.complete = true
    return evidence
  } catch (e) {
    evidence.failedAt = current
    evidence.error = describe(e).slice(0, 1500)
    throw Object.assign(e instanceof Error ? e : Error(evidence.error), { evidence })
  } finally {
    ws.close()
    if (sealDir) rmSync(sealDir, { recursive: true })
  }
}
