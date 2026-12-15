#!/usr/bin/env node
// Read-only history snapshot of the two retired SealDraw releases on the
// Cardano test network (release 1, the pilot, and release 2). It reads the
// public chain through Koios and the two public manifests beside this file,
// and writes seal-draw-web/src/history/releases.json, which the web app
// bundles as its "Past releases" view.
//
// It never builds, signs or submits a transaction, and it uses no key. The
// decoder below is a minimal copy of the retired release's datum shapes
// (origin/main off-chain/src/seal-draw/chain/abi.mjs and decode.mjs) and is
// used only here.
//
//   node scripts/history/snapshot.mjs [--out <file>] [--cache <dir>] [--check]
//
// --check rebuilds the snapshot and exits 1 if it differs from --out.
// The output depends only on the chain and the manifests: no clock, no tip.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const KOIOS = "https://preprod.koios.rest/api/v1/"
export const SCHEMA = "seal-draw/history/v1"
const MANIFESTS = [
  { release: 1, name: "Release 1 (pilot)", file: "manifest-v1.json" },
  { release: 2, name: "Release 2", file: "manifest-v2.json" },
]

// ---------- Manifests ----------
const sortKeys = x => Array.isArray(x) ? x.map(sortKeys)
  : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map(k => [k, sortKeys(x[k])])) : x
/** The manifest's public part must hash to its digest and agree with its top-level fields. */
export function checkManifest(m) {
  const pub = m.v1
  const digest = createHash("sha256").update(JSON.stringify(sortKeys(pub))).digest("hex")
  const ok = m.network === "preprod" && m.magic === 1 && digest === m.manifestDigest && pub.id === m.id &&
    pub.policy === m.drawPolicy && pub.factoryHex === "70" + m.factoryHash &&
    pub.scriptRefs[0] === m.drawReferenceRef.txHash + "#" + m.drawReferenceRef.outputIndex
  if (!ok) throw Error("manifest " + m.id + " does not match its digest")
  return m
}

// ---------- Minimal CBOR Plutus-data decoder ----------
/** CBOR hex -> {constructor, fields} | {int} | {bytes} | {list} | {map}. */
export function plutusData(hex) {
  const b = Buffer.from(hex, "hex")
  let i = 0
  const arg = ai => {
    if (ai < 24) return BigInt(ai)
    const n = { 24: 1, 25: 2, 26: 4, 27: 8 }[ai]
    if (!n) throw Error("cbor: bad length")
    const v = BigInt("0x" + b.subarray(i, i + n).toString("hex")); i += n; return v
  }
  const item = () => {
    const ib = b[i++], mt = ib >> 5, ai = ib & 31
    if (mt === 0) return { int: arg(ai) }
    if (mt === 1) return { int: -1n - arg(ai) }
    if (mt === 2) {
      if (ai === 31) { let s = ""; while (b[i] !== 0xff) s += item().bytes; i++; return { bytes: s } }
      const n = Number(arg(ai)); const s = b.subarray(i, i + n).toString("hex"); i += n; return { bytes: s }
    }
    if (mt === 4 || mt === 5) {
      const out = []
      const one = () => mt === 4 ? out.push(item()) : out.push([item(), item()])
      if (ai === 31) { while (b[i] !== 0xff) one(); i++ } else for (let n = Number(arg(ai)); n > 0; n--) one()
      return mt === 4 ? { list: out } : { map: out }
    }
    if (mt === 6) {
      const tag = Number(arg(ai))
      if (tag === 2 || tag === 3) { const v = BigInt("0x" + (item().bytes || "0")); return { int: tag === 2 ? v : -1n - v } }
      if (tag >= 121 && tag <= 127) return { constructor: tag - 121, fields: item().list }
      if (tag >= 1280 && tag <= 1400) return { constructor: tag - 1280 + 7, fields: item().list }
      if (tag === 102) { const [c, f] = item().list; return { constructor: Number(c.int), fields: f.list } }
    }
    throw Error("cbor: not Plutus data")
  }
  const v = item()
  if (i !== b.length) throw Error("cbor: trailing bytes")
  return v
}

// Shapes of the retired draw validator (SEALDRAW/v1 datums, both releases).
const con = (d, n, arity) => {
  if (d?.constructor !== n || d.fields.length !== arity) throw Error("shape")
  return d.fields
}
const int = d => { if (typeof d?.int !== "bigint") throw Error("int"); return d.int }
const bytes = d => { if (typeof d?.bytes !== "string") throw Error("bytes"); return d.bytes }
const bool = d => { if (d?.constructor !== 0 && d?.constructor !== 1) throw Error("bool"); con(d, d.constructor, 0); return d.constructor === 1 }
const opt = (d, f) => d?.constructor === 1 ? (con(d, 1, 0), null) : f(con(d, 0, 1)[0])
const address = d => {
  const [pay, st] = con(d, 0, 2)
  return { key: bytes(con(pay, 0, 1)[0]), stake: opt(st, s => bytes(con(con(s, 0, 1)[0], 0, 1)[0])) }
}
const terms = d => {
  const f = con(d, 0, 13)
  return {
    drawId: bytes(f[0]), creator: address(f[1]), preset: int(f[2]), price: int(f[3]), receiptAda: int(f[4]), seed: int(f[5]),
    potDeposit: int(f[6]), nodeDeposit: int(f[7]), iterations: int(f[8]), maxIssued: int(f[9]), close: int(f[10]),
    sealEnd: int(f[11]), refundAt: int(f[12]),
  }
}
const status = d => d.constructor === 0 ? (con(d, 0, 0), { kind: "open" })
  : d.constructor === 1 ? (([w, t]) => ({ kind: "settled", winner: Number(int(w)), total: Number(int(t)) }))(con(d, 1, 4))
  : (([h, t]) => ({ kind: "claimed", holder: address(h), total: Number(int(t)) }))(con(d, 2, 2))
export const decode = {
  pot: d => { const f = con(d, 0, 3); return { terms: terms(f[0]), status: status(f[1]), nodeLive: bool(f[2]) } },
  node: d => { const f = con(d, 0, 6); return { terms: terms(f[0]), sold: Number(int(f[1])), refunded: Number(int(f[2])) } },
  order: d => { const f = con(d, 0, 3); return { drawId: bytes(f[0]), owner: address(f[1]), holder: address(f[2]) } },
}

// ---------- Preprod bech32 addresses ----------
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
function bech32(hrp, data8) {
  const words = []; let acc = 0, bits = 0
  for (const x of data8) { acc = (acc << 8) | x; bits += 8; while (bits >= 5) { bits -= 5; words.push((acc >> bits) & 31) } }
  if (bits) words.push((acc << (5 - bits)) & 31)
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
  const polymod = vs => { let c = 1; for (const v of vs) { const t = c >> 25; c = ((c & 0x1ffffff) << 5) ^ v; for (let k = 0; k < 5; k++) if ((t >> k) & 1) c ^= G[k] } return c }
  const hx = [...hrp].map(ch => ch.charCodeAt(0) >> 5).concat([0], [...hrp].map(ch => ch.charCodeAt(0) & 31))
  const pm = polymod([...hx, ...words, 0, 0, 0, 0, 0, 0]) ^ 1
  const sum = [0, 1, 2, 3, 4, 5].map(k => (pm >> (5 * (5 - k))) & 31)
  return hrp + "1" + [...words, ...sum].map(w => CHARSET[w]).join("")
}
export const keyAddress = a => bech32("addr_test", Buffer.from((a.stake ? "00" + a.key + a.stake : "60" + a.key), "hex"))

// ---------- Koios (read-only, cached, throttled) ----------
function koiosClient(cacheDir) {
  let last = 0
  if (cacheDir) mkdirSync(cacheDir, { recursive: true })
  async function call(path, body) {
    const key = createHash("sha256").update(path + "|" + JSON.stringify(body ?? null)).digest("hex").slice(0, 32)
    const file = cacheDir && join(cacheDir, key + ".json")
    if (file && existsSync(file)) return JSON.parse(readFileSync(file, "utf8"))
    for (let attempt = 0; ; attempt++) {
      const wait = last + 400 - Date.now(); if (wait > 0) await new Promise(r => setTimeout(r, wait))
      last = Date.now()
      const res = await fetch(KOIOS + path, body
        ? { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) }
        : { headers: { accept: "application/json" } })
      if ((res.status === 429 || res.status >= 500) && attempt < 6) { await new Promise(r => setTimeout(r, 2000 * (attempt + 1))); continue }
      if (!res.ok) throw Error("Koios " + path.split("?")[0] + " answered " + res.status)
      const json = await res.json()
      if (!Array.isArray(json)) throw Error("Koios " + path.split("?")[0] + " returned no list")
      if (file) writeFileSync(file, JSON.stringify(json))
      return json
    }
  }
  /** Every page of a list endpoint. */
  async function all(path, body) {
    const out = []
    for (let offset = 0; ; offset += 500) {
      const page = await call(path + (path.includes("?") ? "&" : "?") + "limit=500&offset=" + offset, body)
      out.push(...page)
      if (page.length < 500) return out
    }
  }
  return { call, all }
}

/** Everything the snapshot needs about one release, from the chain. */
async function fetchRelease(k, m) {
  const P = m.drawPolicy
  const names = (await k.all("policy_asset_list?_asset_policy=" + P)).map(a => a.asset_name)
  const hashes = new Set((await k.all("credential_txs", { _payment_credentials: [P] })).map(t => t.tx_hash))
  for (const n of names) for (const t of await k.all(`asset_txs?_asset_policy=${P}&_asset_name=${n}&_history=true`)) hashes.add(t.tx_hash)
  const list = [...hashes].sort()
  const txs = []
  for (let i = 0; i < list.length; i += 20) txs.push(...await k.call("tx_info", { _tx_hashes: list.slice(i, i + 20), _inputs: true, _assets: true }))
  if (txs.length !== list.length) throw Error("missing transactions for " + m.id)
  const datumHashes = [...new Set(txs.flatMap(t => [...t.inputs, ...t.outputs]).filter(o => o.inline_datum && o.datum_hash).map(o => o.datum_hash))].sort()
  const datums = {}
  for (let i = 0; i < datumHashes.length; i += 20) for (const d of await k.call("datum_info", { _datum_hashes: datumHashes.slice(i, i + 20) })) datums[d.datum_hash] = d.bytes
  // Receipts still held: their current holders (only needed for open draws).
  const holders = {}
  return { txs, datums, async holdersOf(name) { return holders[name] ??= await k.all(`asset_addresses?_asset_policy=${P}&_asset_name=${name}`) } }
}

// ---------- History ----------
const HASH = /^[0-9a-f]{64}$/
const iso = ms => new Date(Number(ms)).toISOString()
const str = n => String(n)

/**
 * Builds one release's history from its transactions. Every draw state
 * change is read from decoded datums and the policy's mints and burns; any
 * transaction that does not fit the protocol's shapes stops the snapshot.
 */
export async function releaseHistory(meta, m, chain) {
  const P = m.drawPolicy, DRAW = m.drawAddress
  const txs = [...chain.txs].sort((a, b) => a.block_height - b.block_height || a.tx_block_index - b.tx_block_index)
  const outs = t => [...t.outputs].sort((a, b) => a.tx_index - b.tx_index)
  const policyAssets = o => (o.asset_list ?? []).filter(a => a.policy_id === P)
  const atDraw = o => o.payment_addr?.cred === P
  const datumOf = (o, kind) => {
    const hex = chain.datums[o.datum_hash]
    if (!hex) throw Error("datum missing for " + o.tx_hash + "#" + o.tx_index)
    return decode[kind](plutusData(hex))
  }
  const role = o => {
    if (!atDraw(o)) return null
    const names = policyAssets(o).map(a => a.asset_name)
    const kind = names.length === 0 ? "order" : names[0].length === 48 ? "pot" : names[0].length === 52 ? "node" : names[0].length === 56 ? "verify" : null
    if (!kind) throw Error("unknown draw output " + o.tx_hash)
    return { kind, o, d: kind === "verify" ? null : datumOf(o, kind), ref: { txHash: o.tx_hash, outputIndex: o.tx_index } }
  }
  const lov = o => BigInt(o.value)
  const pay = (t, index, cred) => {
    const o = outs(t)[index]
    if (!o || (cred && o.payment_addr.cred !== cred)) throw Error("unexpected payout in " + t.tx_hash)
    return o
  }

  const draws = new Map()
  const drawOf = id => { const d = draws.get(id); if (!d) throw Error("activity for unknown draw " + id); return d }
  const spent = new Set()
  for (const t of txs) for (const i of t.inputs) spent.add(i.tx_hash + "#" + i.tx_index)
  let lastHeight = 0

  for (const t of txs) {
    lastHeight = Math.max(lastHeight, t.block_height)
    if (!HASH.test(t.tx_hash)) throw Error("bad hash")
    const ins = t.inputs.map(role).filter(Boolean), outR = outs(t).map(role).filter(Boolean)
    const mints = (t.assets_minted ?? []).filter(a => a.policy_id === P).map(a => ({ name: a.asset_name, q: BigInt(a.quantity) }))
    const minted = len => mints.filter(x => x.name.length === len && x.q > 0n).map(x => x.name)
    const burned = len => mints.filter(x => x.name.length === len && x.q < 0n).map(x => x.name)
    const potIn = ins.find(r => r.kind === "pot"), potOut = outR.find(r => r.kind === "pot")
    const nodeIn = ins.find(r => r.kind === "node"), nodeOut = outR.find(r => r.kind === "node")
    const at = new Date(t.tx_timestamp * 1000).toISOString()

    for (const id of minted(48)) { // Create
      const p = potOut?.d
      if (!p || p.terms.drawId !== id || p.status.kind !== "open") throw Error("create shape " + t.tx_hash)
      const x = p.terms
      draws.set(id, {
        id, release: m.id, manifestDigest: m.manifestDigest, drawPolicy: P, drawAddress: DRAW,
        createTx: t.tx_hash, createdAt: at, creator: keyAddress(x.creator), creatorKey: x.creator.key,
        terms: {
          preset: Number(x.preset), priceLovelace: str(x.price), receiptLovelace: str(x.receiptAda), seedLovelace: str(x.seed),
          potDepositLovelace: str(x.potDeposit), nodeDepositLovelace: str(x.nodeDeposit), maxTickets: str(x.maxIssued),
          iterations: Number(x.iterations), closeAt: iso(x.close), sealEndAt: iso(x.sealEnd), refundFrom: iso(x.refundAt),
        },
        ticketsIssued: 0, tickets: [], outcome: "open", winnerIndex: null, claim: null, refunds: [], losingBurns: [],
        cancelledOrders: [], verification: { beginTxs: [], discardTxs: [] },
        settleTx: null, sweepTx: null, closeTx: null, reclaimTx: null, reclaimLovelace: null,
      })
    }
    const touch = drawOf
    for (const name of minted(64)) { // Fill
      const d = touch(name.slice(0, 48))
      if (!nodeOut || nodeOut.d.sold !== nodeIn?.d.sold + 1) throw Error("fill shape " + t.tx_hash)
      const index = Number.parseInt(name.slice(52, 58), 16)
      if (index !== d.tickets.length) throw Error("fill order " + t.tx_hash)
      d.tickets.push({ index, fillTx: t.tx_hash })
      d.ticketsIssued = nodeOut.d.sold
    }
    for (const name of minted(56)) { // Begin verification
      const v = outR.find(r => r.kind === "verify" && policyAssets(r.o).some(a => a.asset_name === name))
      if (!v) throw Error("begin shape " + t.tx_hash)
      // The verification datum's terms carry the draw ID in its first field.
      const id = bytes(con(con(plutusData(chain.datums[v.o.datum_hash]), 0, 10)[0], 0, 13)[0])
      touch(id).verification.beginTxs.push(t.tx_hash)
      v.o._draw = id
    }
    for (const name of burned(56)) { // Discard or Settle
      const v = ins.find(r => r.kind === "verify" && policyAssets(r.o).some(a => a.asset_name === name))
      if (!v) throw Error("verify burn shape " + t.tx_hash)
      const id = bytes(con(con(plutusData(chain.datums[v.o.datum_hash]), 0, 10)[0], 0, 13)[0])
      const d = touch(id)
      if (potIn?.d.status.kind === "open" && potOut?.d.status.kind === "settled") {
        d.settleTx = t.tx_hash
        d.winnerIndex = potOut.d.status.winner
      } else d.verification.discardTxs.push(t.tx_hash)
    }
    for (const name of burned(64)) { // Claim, Refund or BurnLosing
      const id = name.slice(0, 48), index = Number.parseInt(name.slice(52, 58), 16), d = touch(id)
      const holderIn = t.inputs.find(i => !atDraw(i) && policyAssets(i).some(a => a.asset_name === name))
      if (!holderIn) throw Error("receipt burn without holder " + t.tx_hash)
      if (potIn?.d.status.kind === "settled" && potOut?.d.status.kind === "claimed") {
        const o = pay(t, 1, holderIn.payment_addr.cred)
        const prize = potIn.d.terms.seed + BigInt(potIn.d.status.total) * potIn.d.terms.price
        if (lov(o) !== prize || index !== potIn.d.status.winner) throw Error("claim amount " + t.tx_hash)
        d.claim = { tx: t.tx_hash, receiptIndex: index, prizeLovelace: str(prize), recipient: o.payment_addr.bech32, at }
      } else if (nodeIn && nodeOut && nodeOut.d.refunded === nodeIn.d.refunded + 1) {
        const o = pay(t, 1, holderIn.payment_addr.cred)
        if (lov(o) !== nodeIn.d.terms.price) throw Error("refund amount " + t.tx_hash)
        d.refunds.push({ tx: t.tx_hash, receiptIndex: index, lovelace: o.value, recipient: o.payment_addr.bech32, at })
      } else if (!potIn && !nodeIn) d.losingBurns.push({ tx: t.tx_hash, receiptIndex: index })
      else throw Error("receipt burn shape " + t.tx_hash)
    }
    for (const name of burned(52)) { // Sweep or Close
      const d = touch(name.slice(0, 48))
      if (!potIn || !potOut || potOut.d.nodeLive) throw Error("node burn shape " + t.tx_hash)
      pay(t, 1, d.creatorKey)
      if (potIn.d.status.kind === "settled") d.sweepTx = t.tx_hash
      else if (potIn.d.status.kind === "open" && nodeIn.d.refunded === nodeIn.d.sold) d.closeTx = t.tx_hash
      else throw Error("node burn state " + t.tx_hash)
    }
    for (const id of burned(48)) { // Reclaim
      const d = touch(id)
      if (!potIn || potIn.d.nodeLive || potIn.d.status.kind === "settled") throw Error("reclaim shape " + t.tx_hash)
      const o = pay(t, 0, d.creatorKey)
      const expected = potIn.d.terms.potDeposit + (potIn.d.status.kind === "claimed" ? 0n : potIn.d.terms.seed)
      if (lov(o) !== expected) throw Error("reclaim amount " + t.tx_hash)
      d.reclaimTx = t.tx_hash
      d.reclaimLovelace = o.value
    }
    // Orders spent without a fill: cancellations, paid back to the owner.
    if (minted(64).length === 0) for (const r of ins.filter(r => r.kind === "order")) {
      const o = pay(t, 0, r.d.owner.key)
      touch(r.d.drawId).cancelledOrders.push({ tx: t.tx_hash, lovelace: o.value })
    }
  }

  // Still-live draw outputs and receipts: what is outstanding, by whom, from when.
  const live = txs.flatMap(t => outs(t).filter(o => atDraw(o) && !spent.has(o.tx_hash + "#" + o.tx_index)).map(role))
  const net = new Map()
  for (const t of txs) for (const a of (t.assets_minted ?? []).filter(a => a.policy_id === P)) net.set(a.asset_name, (net.get(a.asset_name) ?? 0n) + BigInt(a.quantity))
  for (const [name, q] of net) if (q !== 0n && q !== 1n) throw Error("supply of " + name)
  const liveReceipts = [...net].filter(([n, q]) => q === 1n && n.length === 64).map(([n]) => n)

  for (const d of draws.values()) {
    const mine = r => (r.kind === "order" ? r.d.drawId : r.kind === "verify" ? r.o._draw ?? null : r.d.terms.drawId) === d.id
    const pot = live.find(r => r.kind === "pot" && mine(r)), node = live.find(r => r.kind === "node" && mine(r))
    const t = d.terms, ref = r => ({ txHash: r.ref.txHash, outputIndex: r.ref.outputIndex })
    const out = []
    for (const r of live.filter(r => r.kind === "order" && mine(r)))
      out.push({ action: "cancel", who: "order owner", party: keyAddress(r.d.owner), from: null, lovelace: r.o.value, utxo: ref(r) })
    for (const r of live.filter(r => r.kind === "verify" && mine(r)))
      out.push({ action: "discard", who: "anyone (deposit returns to the verifier who started it)", party: null, from: t.refundFrom, lovelace: r.o.value, utxo: ref(r) })
    const receipts = liveReceipts.filter(n => n.startsWith(d.id))
    const receiptRows = []
    for (const n of receipts) {
      const holders = await chain.holdersOf(n)
      receiptRows.push({ index: Number.parseInt(n.slice(52, 58), 16), holder: holders[0]?.payment_address ?? null })
    }
    const status = pot?.d.status.kind
    if (pot && status === "open" && node) {
      if (node.d.sold > 0) {
        out.push({ action: "verify-and-settle", who: "anyone", party: null, from: t.sealEndAt, until: t.refundFrom, lovelace: null, utxo: ref(pot) })
        for (const r of receiptRows) out.push({ action: "refund", who: "receipt holder", party: r.holder, from: t.refundFrom, lovelace: t.priceLovelace, receiptIndex: r.index, utxo: ref(node) })
      }
      out.push({ action: "close", who: "anyone (node deposit returns to the creator)", party: d.creator, from: t.refundFrom, lovelace: t.nodeDepositLovelace, utxo: ref(node) })
      out.push({ action: "reclaim", who: "creator", party: d.creator, from: t.refundFrom, lovelace: str(BigInt(t.potDepositLovelace) + BigInt(t.seedLovelace)), utxo: ref(pot) })
    } else if (pot && status === "settled") {
      if (node) out.push({ action: "sweep", who: "anyone (node deposit returns to the creator)", party: d.creator, from: null, lovelace: t.nodeDepositLovelace, utxo: ref(node) })
      const w = receiptRows.find(r => r.index === pot.d.status.winner)
      out.push({ action: "claim", who: "holder of the winning receipt", party: w?.holder ?? null, from: null, receiptIndex: pot.d.status.winner,
        lovelace: str(BigInt(t.seedLovelace) + BigInt(pot.d.status.total) * BigInt(t.priceLovelace)), utxo: ref(pot) })
      out.push({ action: "reclaim", who: "creator, after the claim", party: d.creator, from: null, lovelace: t.potDepositLovelace, utxo: ref(pot) })
    } else if (pot) {
      if (node) throw Error("claimed pot with a live node " + d.id)
      out.push({ action: "reclaim", who: "creator", party: d.creator, from: null,
        lovelace: str(BigInt(t.potDepositLovelace) + (status === "claimed" ? 0n : BigInt(t.seedLovelace))), utxo: ref(pot) })
    }
    if (status !== "open" || !node) for (const r of receiptRows) if (r.index !== d.winnerIndex)
      out.push({ action: "burn-losing-receipt", who: "receipt holder (optional cleanup; the receipt's ADA is already in their wallet)", party: r.holder, from: null, lovelace: "0", receiptIndex: r.index, utxo: null })
    d.outstanding = out
    d.outcome = d.reclaimTx && !pot ? (d.claim ? "claimed" : d.ticketsIssued > 0 ? "refunded" : "closed-empty") : "open"
    if (!pot && !d.reclaimTx) throw Error("draw without pot or reclaim " + d.id)
    delete d.creatorKey
  }
  return {
    release: meta.release, name: meta.name, id: m.id, manifestDigest: m.manifestDigest, drawPolicy: P, drawAddress: DRAW,
    factory: { hash: m.factoryHash, address: m.factoryAddress },
    referenceScript: m.drawReferenceRef,
    setupTxs: m.confirmations.map(c => ({ step: c.step, txHash: c.txHash })),
    lastActivityHeight: lastHeight,
    draws: [...draws.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
  }
}

export async function snapshot({ cacheDir } = {}) {
  const k = koiosClient(cacheDir)
  const releases = []
  for (const meta of MANIFESTS) {
    const m = checkManifest(JSON.parse(readFileSync(join(HERE, meta.file), "utf8")))
    releases.push(await releaseHistory(meta, m, await fetchRelease(k, m)))
  }
  return { schema: SCHEMA, network: "preprod", source: "chain via Koios; manifests in off-chain/scripts/history", releases }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  const out = resolve(arg("--out") ?? join(HERE, "../../../seal-draw-web/src/history/releases.json"))
  const text = JSON.stringify(await snapshot({ cacheDir: arg("--cache") }), null, 2) + "\n"
  if (process.argv.includes("--check")) {
    const same = existsSync(out) && readFileSync(out, "utf8") === text
    console.log(same ? "snapshot matches " + out : "snapshot differs from " + out)
    process.exit(same ? 0 : 1)
  }
  writeFileSync(out, text)
  console.log("wrote " + out)
}
