// Optional fee-only contributor for the bounded SealDraw Preprod pilot.
// Separate from the permissionless verifier and the magic-42 demo poller.
import { randomBytes } from "node:crypto"
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as wait } from "node:timers/promises"
import { BlockfrostProvider, MeshWallet, TxBuilder, resolveTxHash, serializeData } from "@meshsdk/core"
import { parse } from "dotenv"
import { buildEvaluated, classify, refStr } from "../adapters/common.mjs"
import { FACTORY_TOKEN_HEX, PRESET, nodeName, presetTerms, termsData } from "../chain/abi.mjs"
import { toBech32 } from "../chain/decode.mjs"
import { checkManifest } from "../chain/manifest.mjs"
import { slotStartMs } from "../chain/mesh.mjs"
import { context, contribute } from "../chain/plans.mjs"
import { PREPROD } from "../service/identity.ts"
import { pin as releaseDigest } from "../adapters/wire.mjs"
export { releaseDigest }

const hash32 = /^[a-f0-9]{64}$/
const check = (ok, msg) => { if (!ok) throw new SealError(msg) }
class SealError extends Error {}
const reason = e => e instanceof SealError ? e.message : "provider-or-build-failed"
const HEADROOM = 60_000n
const MAX_FEE = 1_500_000n

// Recompute the browser's immutable API v1 digest from actual fields.
export function release(m, pin) {
  checkManifest(m)
  check(hash32.test(pin) && pin === m.manifestDigest && pin === releaseDigest(m), "release-pin-mismatch")
  check(m.drawAddress === toBech32({ script: m.drawPolicy }) &&
    m.factoryAddress === toBech32({ script: m.factoryHash }), "wrong-address")
  check(m.capabilities?.includes("contribute"), "contributions-disabled")
  return context(m)
}

async function chainTime(provider, now) {
  const g = await provider.get("genesis")
  const b = await provider.get("blocks/" + PREPROD.pinnedBlock.height)
  const p = await provider.get("epochs/latest/parameters")
  check(Number(g.network_magic) === PREPROD.magic && Number(g.system_start) === PREPROD.systemStart &&
    b.height === PREPROD.pinnedBlock.height && b.hash === PREPROD.pinnedBlock.hash, "wrong-network")
  check(Number(p.protocol_major_ver) === 11 && Number(p.max_tx_size) === 16384 &&
    Number(p.coins_per_utxo_size) === 4310, "unexpected-limits")
  const tip = await provider.get("blocks/latest")
  const t = slotStartMs(tip.slot)
  check(hash32.test(tip.hash) && BigInt(tip.time) * 1000n === t &&
    t <= BigInt(now()) + 2000n && BigInt(now()) - t <= 90_000n, "stale-or-invalid-tip")
  return t
}

// BlockfrostProvider.fetchAddressUTxOs catches request failures as []. A
// failed page must not be reported as a successful empty check.
async function scan(provider, address, firstDraw) {
  const out = []
  for (let page = 1; page <= 32; page++) {
    let rows
    try { rows = await provider.get("addresses/" + address + "/utxos?count=100&page=" + page) }
    catch (err) {
      // Mesh 2.0.1 stringifies the HTTP error. Blockfrost returns this 404
      // before an address's first payment. Require independent proof that
      // the authenticated factory has not admitted a single draw.
      let response
      try { response = JSON.parse(err) } catch { throw new SealError("address-scan-failed") }
      check(page === 1 && firstDraw && response?.status === 404 && response?.data?.status_code === 404 &&
        response.data.message === "The requested component has not been found." &&
        await firstDraw(), "address-scan-failed")
      return []
    }
    check(Array.isArray(rows) && rows.length <= 100, "bad-page")
    for (const row of rows) {
      if (row.address !== address || row.reference_script_hash || !hash32.test(row.tx_hash)) continue
      out.push(await provider.toUTxO(row, row.tx_hash))
    }
    if (rows.length < 100) return out
  }
  throw new SealError("too-many-outputs")
}

export function eligible(utxos, ctx, tip, now) {
  const pots = new Map(), nodes = new Map()
  for (const mesh of utxos) {
    try {
      const u = classify(mesh, ctx)
      if (!["pot", "node"].includes(u.kind) || mesh.output.scriptRef ||
          mesh.output.address !== toBech32({ script: ctx.policy }) || Object.keys(u.assets).length !== 1) continue
      const n = u.datum, t = n.terms, id = t.drawId
      if (!/^[a-f0-9]{48}$/.test(id) || tip < t.close || now < t.close ||
          t.sealEnd - (now > tip ? now : tip) < HEADROOM) continue
      const expected = presetTerms(id, t.creator, t.close)
      if (serializeData(termsData(t)) !== serializeData(termsData(expected))) continue
      if (u.kind === "pot" && u.assets[ctx.policy + id] === 1n && n.status.kind === "open" &&
          n.nodeLive && u.lovelace === t.potDeposit + t.seed) pots.set(id, u)
      if (u.kind === "node" && u.assets[ctx.policy + nodeName(id)] === 1n && n.frozen === null &&
          n.sold >= 0 && BigInt(n.sold) <= t.maxIssued && n.refunded === 0 && hash32.test(n.acc) &&
          u.lovelace === t.nodeDeposit + t.price * BigInt(n.sold)) nodes.set(id, u)
    } catch { /* Unrelated or malformed inline datum. */ }
  }
  return [...nodes].filter(([id, n]) => pots.has(id) &&
    serializeData(termsData(pots.get(id).datum.terms)) === serializeData(termsData(n.datum.terms)))
    .sort(([,a], [,b]) => Number(a.datum.terms.sealEnd - b.datum.terms.sealEnd))
}

function privateDir(dir) {
  check(isAbsolute(dir), "invalid-state-path")
  const s = lstatSync(dir)
  check(s.isDirectory() && s.uid === process.getuid() && (s.mode & 0o777) === 0o700, "unsafe-state-dir")
}

function privateFile(path) {
  check(isAbsolute(path), "invalid-file-path")
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    check(s.isFile() && s.uid === process.getuid() && (s.mode & 0o777) === 0o600 && s.size <= 4096, "unsafe-file")
    return readFileSync(fd, "utf8").trim()
  } finally { closeSync(fd) }
}

// Reserve durably before sending. An uncertain outcome, restart or race must
// never authorize a second contribution. Only the public body hash persists.
function reserve(dir, path, hash) {
  let fd
  try { fd = openSync(path, "wx", 0o600) }
  catch (e) { if (e.code === "EEXIST") return false; throw e }
  try { writeFileSync(fd, hash); fsyncSync(fd) } finally { closeSync(fd) }
  const parent = openSync(dir, "r")
  try { fsyncSync(parent) } finally { closeSync(parent) }
  return true
}

async function prepare({ provider, builder, wallet, m, ctx, node, tip }) {
  const { txHash, outputIndex } = m.drawReferenceRef
  const [reference] = await provider.fetchUTxOs(txHash, outputIndex)
  check(reference?.output.scriptRef && reference.output.scriptHash === ctx.policy &&
    refStr(reference.input) === refStr(m.drawReferenceRef), "wrong-reference")
  const changeAddress = await wallet.getChangeAddress()
  check(changeAddress.startsWith("addr_test1"), "wrong-fee-network")
  const utxos = (await scan(provider, changeAddress)).filter(({ output: o }) =>
    !o.dataHash && !o.plutusData && o.amount.length === 1 && o.amount[0].unit === "lovelace")
  check(utxos.length >= 2, "need-fee-and-collateral")
  const plan = contribute(ctx, { node, nonce: randomBytes(32).toString("hex"), nowMs: tip })
  async function evaluate(tx) {
    const rows = await provider.evaluateTx(tx)
    check(rows.length === 1 && rows[0].tag === "SPEND", "wrong-redeemers")
    const { tag, index, budget: { mem, steps } } = rows[0]
    check(Number.isSafeInteger(mem) && mem > 0 && mem <= 1_500_000 &&
      Number.isSafeInteger(steps) && steps > 0 && steps <= 900_000_000, "outside-budget")
    return [{ tag, index, mem, steps }]
  }
  const { built } = await buildEvaluated({ meshBuilder: builder, evaluate, plan,
    scripts: { draw: { reference } }, payer: { changeAddress, utxos } })
  check(built.fee > 0n && built.fee <= MAX_FEE && built.outputs.slice(1).every(o => o.address === changeAddress),
    "fee-or-change")
  check(built.collateral?.total > 0n && built.collateral.total <= 2_250_000n &&
    (!built.collateral.return || built.collateral.return.address === changeAddress), "unsafe-collateral")
  const [measured] = await evaluate(built.tx)
  check(measured.mem <= Number(built.exUnits.mem) && measured.steps <= Number(built.exUnits.steps), "budget-changed")
  return built
}

export async function poll({ provider, manifest: m, pin, now = Date.now, signer, dir, submit = false }) {
  const ctx = release(m, pin)
  const tip = await chainTime(provider, now)
  const unused = async () => {
    const factory = await scan(provider, m.factoryAddress)
    return factory.some(mesh => {
      if (mesh.input.txHash !== m.bootstrapTx || mesh.output.address !== m.factoryAddress) return false
      const u = classify(mesh, ctx)
      return u.kind === "factory" && u.assets[ctx.factory + FACTORY_TOKEN_HEX] === 1n &&
        u.datum.drawPolicy === ctx.policy && u.datum.preset === BigInt(PRESET.id) &&
        u.datum.remaining === PRESET.maxIssued
    })
  }
  const draws = eligible(await scan(provider, m.drawAddress, unused), ctx, tip, BigInt(now()))
  if (submit !== true) return { status: "dry-run", eligible: draws.map(([id]) => id) }
  privateDir(dir)
  const pending = []
  for (const [draw, node] of draws) {
    const path = join(dir, ctx.policy + "-" + draw)
    try {
      const hash = privateFile(path)
      check(hash32.test(hash), "invalid-reservation")
      pending.push({ draw, hash })
      continue
    } catch (e) { if (e.code !== "ENOENT") throw e }
    const { wallet, builder } = await signer()
    const tx = await prepare({ provider, builder, wallet, m, ctx, node, tip })
    const liveTip = await chainTime(provider, now)
    const live = eligible(await scan(provider, m.drawAddress), ctx, liveTip, BigInt(now()))
    check(liveTip >= tip && live.some(([id, n]) => id === draw && refStr(n.ref) === refStr(node.ref)),
      "changed-or-expired")
    await tx.sign({ signers: wallet })
    check(tx.signedTx.length / 2 <= 8192 && hash32.test(tx.txHash) && resolveTxHash(tx.signedTx) === tx.txHash,
      "wrong-signed-body")
    check(BigInt(now()) + HEADROOM <= node.datum.terms.sealEnd, "too-late")
    if (!reserve(dir, path, tx.txHash)) return { status: "reserved", draw }
    const metrics = { draw, hash: tx.txHash, fee: String(tx.fee), bytes: tx.signedTx.length / 2 }
    try {
      if (await provider.submitTx(tx.signedTx) === tx.txHash) return { status: "submitted", ...metrics }
    } catch { /* An ACK may have been lost. The durable hash wins. */ }
    return { status: "uncertain", ...metrics }
  }
  return pending.length ? { status: "reserved", pending } : { status: "idle" }
}

function privateProvider(env) {
  const cfg = parse(privateFile(env.SEALDRAW_SEAL_PROVIDER_FILE))
  check(cfg.CARDANO_NETWORK === "preprod", "expected-preprod")
  let provider
  if (/^preprod[a-zA-Z0-9]{20,64}$/.test(cfg.BLOCKFROST_PROJECT_ID ?? "")) {
    provider = new BlockfrostProvider(cfg.BLOCKFROST_PROJECT_ID)
  } else {
    check(/^[a-zA-Z0-9-]{8,63}$/.test(cfg.DEMETER_API_KEY ?? ""), "invalid-provider")
    provider = new BlockfrostProvider("https://" + cfg.DEMETER_API_KEY + ".cardano-preprod.blockfrost-m1.demeter.run/api/v0")
  }
  Object.assign(provider._axiosInstance.defaults, { proxy: false, maxRedirects: 0, timeout: 8000 })
  return provider
}

async function main(args, env) {
  check(args.every(a => ["--submit", "--watch", "--observe"].includes(a)), "unknown-option")
  const observe = args.includes("--observe")
  const submit = args.includes("--submit")
  check(!(observe && submit), "observer-cannot-submit")
  if (!args.length && !env.SEALDRAW_SEAL_MANIFEST) return console.log(JSON.stringify({ status: "unconfigured", submit: false }))
  const m = JSON.parse(readFileSync(env.SEALDRAW_SEAL_MANIFEST, "utf8"))
  const pin = env.SEALDRAW_SEAL_MANIFEST_SHA256
  release(m, pin)
  const provider = observe ? (await import("./observe.mjs")).observer(m) : privateProvider(env)
  async function signer() {
    const words = privateFile(env.SEALDRAW_SEAL_FEE_FILE).split(/\s+/)
    check([12,15,18,21,24].includes(words.length) && words.every(w => /^[a-z]+$/.test(w)), "invalid-fee-file")
    const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } })
    await wallet.init()
    return { wallet, builder: new TxBuilder({ network: "preprod", provider, evaluator: null }) }
  }
  if (submit) privateDir(env.SEALDRAW_SEAL_STATE_DIR)
  do {
    try { console.log(JSON.stringify(await poll({ provider, manifest: m, pin, signer,
      dir: env.SEALDRAW_SEAL_STATE_DIR, submit }))) }
    catch (e) {
      if (!args.includes("--watch")) throw e
      console.error(JSON.stringify({ status: "blocked", reason: reason(e) }))
    }
    if (args.includes("--watch")) await wait(30_000)
  } while (args.includes("--watch"))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).catch(e => {
    console.error(JSON.stringify({ status: "blocked", reason: reason(e) }))
    process.exitCode = 1
  })
}
