// Local test ADA only. No faucet, wallet connection, public network or app privilege.
import { randomBytes } from "node:crypto"
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as wait } from "node:timers/promises"
import { applyCborEncoding, customNetwork, deserializeDatum, MeshWallet, output, resolveScriptHash,
  serializeData, serializePlutusScript, spend, toUtxo, TxBuilder, validity, YaciProvider } from "@meshsdk/core"
import { blake2b } from "@meshsdk/core-cst"

export const POLICY = "b1aba64e02848a731e4c4f649c27995c5a845ea82dd2aec049968a69"
export const WINDOW = 30_000
const MAX_FEE = 1_500_000n
const UNITS = { mem: 1_500_000, steps: 900_000_000 }
const hex32 = /^[0-9a-f]{64}$/
const prefix = Buffer.from("LOTBILL/v4/contribution").toString("hex")
export const mix = (acc, nonce) => blake2b.hash(prefix + acc + nonce, 32)
const data = x => ({ type: "CBOR", content: serializeData(x) })
const constr = (alternative, ...fields) => ({ alternative, fields })
export const check = (ok, message) => { if (!ok) throw new PollError(message) }
class PollError extends Error {}
export const problem = error => error instanceof PollError ? error.message : "local-provider-or-build-failed"

export function scriptIdentity() {
  const file = new URL("../../blueprint/plutus.json", import.meta.url)
  const { validators } = JSON.parse(readFileSync(file, "utf8"))
  let code
  for (const handler of ["mint", "spend"]) {
    const v = validators.find(v => v.title === "lotbill_seal.lotbill_seal." + handler)
    check(v?.hash === POLICY, "wrong-blueprint")
    code = applyCborEncoding(v.compiledCode)
    check(resolveScriptHash(code, "V3") === POLICY, "wrong-blueprint")
  }
  return { code, address: serializePlutusScript({ code, version: "V3" }, undefined, 0).address }
}

function decode(x) {
  if (typeof x.bytes === "string") return x.bytes
  if (typeof x.int === "bigint") return x.int
  return constr(Number(x.constructor), ...x.fields.map(decode))
}
function tag(x, index, count = 0) {
  return x?.alternative === index && x.fields.length === count
}

// Look at both the unique open pot and root. Anyone can put arbitrary
// untagged or malformed data at a script address. Never let that stop a scan.
export function discover(utxos, address, now) {
  const pots = new Map(), nodes = new Map()
  for (const u of utxos) {
    const o = u.output
    if (o?.address !== address || o.scriptRef || !o.plutusData || o.amount?.length !== 2) continue
    const token = o.amount.find(m => m.unit.startsWith(POLICY) && m.quantity === "1")
    if (!token) continue
    try {
      const datum = decode(deserializeDatum(o.plutusData))
      const [terms, h, sold, refunded, acc, split, merged] = datum.fields
      if (!tag(terms, 0, 10)) continue
      const [draw, , price, close, seed, pot, node, reward, iterations, delay] = terms.fields
      if (!/^[0-9a-f]{48}$/.test(draw) || price !== 5000000n || seed !== 3000000n || pot !== 8000000n ||
          node !== 3000000n || reward !== 2000000n || iterations !== 1024n || ![30000n, 900000n].includes(delay)) continue
      const lovelace = BigInt(o.amount.find(m => m.unit === "lovelace").quantity)
      const base = POLICY + draw
      if (token.unit === base && tag(datum, 0, 4) && tag(h, 0) && tag(sold, 1) && refunded === 0n && lovelace === pot + seed) {
        pots.set(draw, serializeData(terms))
        continue
      }
      if (token.unit !== base + "0001" || !tag(datum, 0, 7) || h !== 1n || typeof sold !== "bigint" ||
          sold < 0n || sold > 10000n || refunded !== 0n || !hex32.test(acc) || !tag(merged, 1) ||
          !(tag(split, 0) || tag(split, 1)) || lovelace !== (tag(split, 1) ? node : 4091000000n) + sold * price) continue
      const start = Number(close), end = start + WINDOW
      if (!Number.isSafeInteger(start) || !(start <= now && now < end)) continue
      nodes.set(draw, { draw, start, end, datum, utxo: u, acc, terms: serializeData(terms) })
    } catch { /* malformed output */ }
  }
  return [...nodes.values()].filter(n => pots.get(n.draw) === n.terms).sort((a, b) => a.end - b.end)
}

export function endpoint(raw, protocol) {
  let u
  try { u = new URL(raw) } catch { throw new PollError("invalid-local-endpoint") }
  check(u.protocol === protocol && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) &&
    !u.username && !u.password && !u.search && !u.hash, "invalid-local-endpoint")
  return u.href
}

export function configuration(env, submit) {
  if (!submit && !env.LOTBILL_SEAL_NETWORK) return null
  check(env.LOTBILL_SEAL_NETWORK === "yaci-42", "expected-yaci-42")
  const indexer = endpoint(env.INDEXER_URL, "http:")
  const ogmios = endpoint(env.OGMIOS_URL, "ws:")
  if (!submit) return { indexer, ogmios }
  const ref = /^([0-9a-f]{64})#(0|[1-9][0-9]{0,4})$/.exec(env.LOTBILL_SEAL_REFERENCE)
  const state = env.LOTBILL_SEAL_STATE_DIR, key = env.LOTBILL_SEAL_KEY_FILE
  check(ref && isAbsolute(state ?? "") && isAbsolute(key ?? ""), "missing-signing-configuration")
  return { indexer, ogmios, state, key, hash: ref[1], index: Number(ref[2]) }
}

export function chainStart(block, genesis, limits, now) {
  const tip = Number(block.time) * 1000
  const start = tip - Number(block.slot) * 1000
  check(genesis.network === "testnet" && genesis.networkMagic === 42 && Date.parse(genesis.startTime) === start &&
    limits.version.major === 11 && limits.maxTransactionSize.bytes === 16384, "unexpected-devnet")
  check(Number.isSafeInteger(start) && Math.abs(tip - now) <= 15_000, "stale-tip")
  return start
}

async function connect(url) {
  const ws = new WebSocket(url)
  let id = 0
  function receive(start) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.close(); reject(new PollError("ogmios-timeout")) }, 6000)
      const finish = value => { clearTimeout(timer); resolve(value) }
      ws.onerror = ws.onclose = () => { clearTimeout(timer); reject(new PollError("ogmios-unavailable")) }
      start(finish)
    })
  }
  await receive(done => { ws.onopen = () => done() })
  return {
    close: () => ws.close(),
    async rpc(method, params = {}) {
      const raw = await receive(done => {
        ws.onmessage = ev => done(ev.data)
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }))
      })
      const msg = JSON.parse(raw)
      check(msg.id === id && !msg.error, "ogmios-" + method + "-failed")
      return msg.result
    },
  }
}

function words(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    check(st.isFile() && st.uid === process.getuid() && (st.mode & 0o777) === 0o600 && st.size <= 512, "unsafe-key-file")
    const mnemonic = readFileSync(fd, "utf8").trim().split(/\s+/)
    check([12, 15, 18, 21, 24].includes(mnemonic.length) && mnemonic.every(w => /^[a-z]+$/.test(w)), "invalid-devnet-key")
    return mnemonic
  } finally { closeSync(fd) }
}

export function privateDirectory(dir) {
  const st = lstatSync(dir)
  check(st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o777) === 0o700, "unsafe-state-dir")
}

// A durable, exclusive reservation *before* the only submission. Never store
// a signing key, nonce or signed bytes. Ambiguity costs liveness, not a second fee.
export async function oncePerDraw(dir, start, draw, confirmed, prepare, send) {
  privateDirectory(dir)
  const file = join(dir, start + "-" + POLICY + "-" + draw)
  const prior = async () => {
    const hash = readFileSync(file, "utf8")
    check(hex32.test(hash), "incomplete-reservation")
    return { draw, hash, status: await confirmed(hash) ? "confirmed" : "uncertain" }
  }
  try { return await prior() } catch (e) { if (e.code !== "ENOENT") throw e }
  const tx = await prepare()
  check(hex32.test(tx.hash), "invalid-hash")
  let fd
  try { fd = openSync(file, "wx", 0o600) } catch (e) {
    if (e.code === "EEXIST") return prior()
    throw e
  }
  try { writeFileSync(fd, tx.hash); fsyncSync(fd) } finally { closeSync(fd) }
  const parent = openSync(dir, "r")
  try { fsyncSync(parent) } finally { closeSync(parent) }
  let status = "uncertain"
  try {
    if (await send(tx.signed) === tx.hash) status = "submitted"
  } catch { /* Reconcile by hash on the next scan. */ }
  return { draw, hash: tx.hash, status, ...tx.metrics }
}

export function checkFee(fee) {
  check(BigInt(fee) > 0n && BigInt(fee) <= MAX_FEE, "fee-out-of-bounds")
}

async function prepare(cfg, provider, rpc, start, n) {
  const reference = (await provider.fetchUTxOs(cfg.hash, cfg.index).catch(() => { throw new PollError("reference-fetch-failed") })).find(u =>
    u.input.txHash === cfg.hash && u.input.outputIndex === cfg.index && u.output.scriptHash === POLICY && u.output.scriptRef)
  check(reference, "missing-script-reference")
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: words(cfg.key) } })
  await wallet.init()
  const changeAddress = await wallet.getChangeAddress()
  const utxos = (await provider.fetchAddressUTxOs(changeAddress)).filter(({ output: o }) =>
    o.address === changeAddress && !o.scriptRef && !o.dataHash && !o.plutusData && o.amount.length === 1 && o.amount[0].unit === "lovelace")
  check(utxos.length >= 2, "need-dedicated-fee-and-collateral-utxos")
  const network = customNetwork({ name: "devnet", magic: 42, systemStart: start, slotLengthMs: 1000, epochLength: 432000 })
  const builder = new TxBuilder({ provider, network, evaluator: null })
  const nonce = randomBytes(32).toString("hex")
  const next = structuredClone(n.datum)
  next.fields[4] = mix(n.acc, nonce)
  const root = toUtxo(n.utxo)
  const tx = await builder.build([
    spend.plutus({ utxo: root, script: { reference: toUtxo(reference) }, redeemer: { data: data(constr(4, nonce)), exUnits: UNITS } }),
    output({ address: root.address, value: root.value, datum: { type: "inline", data: data(next) } }),
    validity({ from: Math.ceil(n.start / 1000) * 1000, until: Math.floor(n.end / 1000) * 1000 }),
  ], { payer: { changeAddress, utxos } }).catch(() => { throw new PollError("contribution-build-failed") })
  checkFee(tx.fee)
  check(tx.outputs.slice(1).every(o => o.address === changeAddress), "unexpected-payee")
  const results = await rpc("evaluateTransaction", { transaction: { cbor: tx.tx } })
  const budget = results[0]?.budget
  check(results.length === 1 && budget?.memory <= UNITS.mem && budget.cpu <= UNITS.steps, "unexpected-budget")
  check(Date.now() >= n.start && Date.now() + 2500 < n.end, "too-late")
  await tx.sign({ signers: wallet }).catch(() => { throw new PollError("devnet-signing-failed") })
  const bytes = tx.signedTx.length / 2
  check(bytes <= 8192, "oversized-transaction")
  return { hash: tx.txHash, signed: tx.signedTx, metrics: { bytes, fee: Number(tx.fee), mem: budget.memory, cpu: budget.cpu } }
}

export async function withDevnet(cfg, run) {
  const { address, code } = scriptIdentity()
  const provider = new YaciProvider(cfg.indexer, cfg.admin)
  // Pin the SDK transport to the exact loopback endpoint even with a proxy in the environment.
  for (const client of [provider._axiosInstance, provider._adminAxiosInstance]) {
    if (client) Object.assign(client.defaults, { proxy: false, maxRedirects: 0, timeout: 6000 })
  }
  const { rpc, close } = await connect(cfg.ogmios)
  try {
    const genesis = await rpc("queryNetwork/genesisConfiguration", { era: "shelley" })
    const limits = await rpc("queryLedgerState/protocolParameters")
    const block = await provider.get("blocks/latest")
    const start = chainStart(block, genesis, limits, Date.now())
    return await run({ address, code, provider, start, rpc, tip: Number(block.time) * 1000 })
  } finally { close() }
}

// The SDK's fetchAddressUTxOs returns [] for every HTTP error. An outage
// must not look like a successful scan with no active draws.
async function scan(provider, address) {
  const utxos = []
  for (let page = 1; ; page++) {
    const rows = await provider.get("addresses/" + address + "/utxos?page=" + page)
    check(Array.isArray(rows), "invalid-indexer-page")
    if (rows.length === 0) return utxos
    for (const row of rows) {
      if (row.reference_script_hash || row.script_ref || !row.inline_datum) continue
      utxos.push(await provider.toUTxO(row, row.tx_hash))
    }
  }
}

export function checkJournal(cfg, start) {
  privateDirectory(cfg.state)
  const genesis = join(cfg.state, "genesis")
  if (existsSync(genesis)) {
    check(readFileSync(genesis, "utf8") === String(start), "different-devnet-genesis")
    check(readFileSync(join(cfg.state, "reference"), "utf8").trim() === cfg.hash + "#" + cfg.index, "different-script-reference")
  }
}

export async function poll(cfg) {
  if (!cfg) return [{ status: "unconfigured", mode: "dry-run" }]
  return withDevnet(cfg, async ({ address, provider, start, rpc, tip }) => {
    if (cfg.key) checkJournal(cfg, start)
    const nodes = discover(await scan(provider, address), address, tip)
    if (!nodes.length) return [{ status: "idle" }]
    const rows = []
    for (const n of nodes) {
      if (!cfg.key) { rows.push({ draw: n.draw, status: "eligible", mode: "dry-run" }); continue }
      const confirmed = async hash => (await provider.fetchUTxOs(hash, 0).catch(() => [])).some(u =>
        u.input.txHash === hash && u.output.address === address && u.output.amount.some(m => m.unit === POLICY + n.draw + "0001"))
      try {
        const row = await oncePerDraw(cfg.state, start, n.draw, confirmed,
          () => prepare(cfg, provider, rpc, start, n),
          async cbor => (await rpc("submitTransaction", { transaction: { cbor } })).transaction.id)
        rows.push(row)
        // Don't immediately spend the same fee inputs on another draw while
        // the first transaction is still waiting on the indexer.
        if (row.status === "submitted" && n !== nodes.at(-1)) {
          let seen = false
          for (let i = 0; i < 8 && !seen; i++) {
            await wait(500)
            seen = await confirmed(row.hash)
          }
          if (!seen) break
        }
      } catch (e) { rows.push({ draw: n.draw, status: "error", reason: problem(e) }) }
    }
    return rows
  })
}

async function main(args) {
  check(args.every(arg => ["--once", "--submit"].includes(arg)), "unknown-option")
  const cfg = configuration(process.env, args.includes("--submit"))
  do {
    try {
      const rows = await poll(cfg)
      for (const row of rows) console.log(JSON.stringify(row))
      if (args.includes("--once") && rows.some(r => r.status === "error" || r.status === "uncertain")) process.exitCode = 1
    } catch (e) {
      if (args.includes("--once")) throw e
      console.error(JSON.stringify({ status: "error", reason: problem(e) }))
    }
    if (args.includes("--once")) return
    await wait(cfg ? 2000 : 60000)
  } while (true)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => {
    console.error(JSON.stringify({ status: "error", reason: problem(e) }))
    process.exitCode = 1
  })
}
