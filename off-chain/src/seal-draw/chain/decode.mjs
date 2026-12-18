// Chain -> plan inputs: decodes Mesh UTxOs and inline datums into the objects
// abi.mjs encodes (the inverse of abi.mjs; round-trip tested). Anything that
// does not decode exactly is reported as null: such a UTxO has no role.
import { deserializeDatum, deserializeAddress, serializeAddressObj, pubKeyAddress, scriptAddress, serializeData } from "@meshsdk/core"
import { potData, nodeData, orderData, factoryData, verifyData, nodeName, prizeAt } from "./abi.mjs"

// MeshJS 2.0.1 deserializeDatum reads a negative CBOR bignum (any integer
// below -2^64) as -n instead of -1-n: one too high. Discriminants and forms
// are such integers. int() corrects it; decodeDatum() then requires the
// decoded value to re-encode to the exact on-chain bytes, so a value at the
// boundary, or a datum in another valid CBOR encoding, gets no role instead
// of a wrong one.
const NEG_BIGNUM = -(2n ** 64n)

const con = (d, n, arity) => {
  if (d?.constructor === undefined || BigInt(d.constructor) !== BigInt(n) || d.fields.length !== arity) throw Error("shape")
  return d.fields
}
const int = d => {
  if (d?.int === undefined) throw Error("int")
  const v = BigInt(d.int)
  return v < NEG_BIGNUM ? v - 1n : v
}
const num = d => Number(int(d))
const bytes = d => { if (typeof d?.bytes !== "string") throw Error("bytes"); return d.bytes }
const opt = (d, f) => BigInt(d.constructor) === 1n ? (con(d, 1, 0), null) : f(con(d, 0, 1)[0])
const pair = d => { const [a, b] = con(d, 0, 2); return [int(a), int(b)] }
const ref = d => { const [h, i] = con(d, 0, 2); return { txHash: bytes(h), outputIndex: num(i) } }
const bool = d => { const n = BigInt(d.constructor); con(d, n, 0); if (n > 1n) throw Error("bool"); return n === 1n }

/** Plutus Address -> { key, stake } (key payment, inline key stake or none). Script payments are refused. */
function address(d) {
  const [pay, st] = con(d, 0, 2)
  const key = bytes(con(pay, 0, 1)[0])
  const stake = opt(st, s => bytes(con(con(s, 0, 1)[0], 0, 1)[0]))
  return { key, stake }
}

function terms(d) {
  const f = con(d, 0, 13)
  return {
    drawId: bytes(f[0]), creator: address(f[1]), preset: num(f[2]), price: int(f[3]), receiptAda: int(f[4]), seed: int(f[5]),
    potDeposit: int(f[6]), nodeDeposit: int(f[7]), iterations: int(f[8]), maxIssued: int(f[9]), close: int(f[10]), sealEnd: int(f[11]), refundAt: int(f[12]),
  }
}

function status(d) {
  const n = BigInt(d.constructor)
  if (n === 0n) return (con(d, 0, 0), { kind: "open" })
  if (n === 1n) { const f = con(d, 1, 4); return { kind: "settled", winner: num(f[0]), total: num(f[1]), root: bytes(f[2]), y: bytes(f[3]) } }
  const f = con(d, 2, 2)
  return { kind: "claimed", holder: address(f[0]), total: num(f[1]) }
}

function frozen(d) {
  const f = con(d, 0, 4)
  return { digest: bytes(f[0]), left: num(f[1]), right: num(f[2]), nodes: num(f[3]) }
}

function phase(d) {
  const n = BigInt(d.constructor)
  if (n === 0n) return (con(d, 0, 0), { kind: "encode" })
  if (n === 1n || n === 2n) { const f = con(d, n, 2); return { kind: n === 1n ? "disc" : "ell", counter: num(f[0]), rounds: num(f[1]) } }
  if (n === 4n) return (con(d, 4, 0), { kind: "done" })
  const f = con(d, 3, 5)
  const table = opt(f[4], t => { if (!t.list || t.list.length !== 2) throw Error("table"); return t.list.map(pair) })
  return { kind: "exp", acc: pair(f[0]), bit: num(f[1]), l: int(f[2]), r: int(f[3]), table }
}

export const decoders = {
  pot: d => { const f = con(d, 0, 4); return { terms: terms(f[0]), status: status(f[1]), nodes: opt(f[2], num), closed: num(f[3]) } },
  node: d => {
    const f = con(d, 0, 10)
    return {
      terms: terms(f[0]), h: num(f[1]), sold: num(f[2]), refunded: num(f[3]), held: int(f[4]), acc: bytes(f[5]), contributions: num(f[6]),
      funder: opt(f[7], address), split: opt(f[8], num), frozen: opt(f[9], frozen),
    }
  },
  order: d => { const f = con(d, 0, 3); return { drawId: bytes(f[0]), owner: address(f[1]), holder: address(f[2]) } },
  /** Factory {draw_policy, preset}. */
  factory: d => { const f = con(d, 0, 2); return { drawPolicy: bytes(f[0]), preset: int(f[1]) } },
  verify: d => {
    const f = con(d, 0, 11)
    return { terms: terms(f[0]), root: bytes(f[1]), total: num(f[2]), y: pair(f[3]), ySer: bytes(f[4]), proof: pair(f[5]), disc: int(f[6]), ell: int(f[7]), phase: phase(f[8]), anchor: ref(f[9]), starter: address(f[10]) }
  },
  /**
   * contracts-library SettingsDatum {current: ProtocolSettings{params}, next,
   * next_apply}; only `current` matters to Create.
   */
  settings: d => {
    const [current, next, nextApply] = con(d, 0, 3)
    const [params] = con(current, 0, 1)
    const [pause, minSale, maxSale, minPrice] = con(params, 0, 4)
    opt(next, x => x)
    opt(nextApply, int)
    return { pauseNewDraws: bool(pause), minSaleMs: int(minSale), maxSaleMs: int(maxSale), minTicketPrice: int(minPrice) }
  },
}

const encoders = {
  pot: x => potData(x.terms, x.status, x.nodes, x.closed),
  node: x => nodeData(x.terms, x),
  order: orderData,
  factory: factoryData,
  verify: verifyData,
}

/**
 * Decode one inline datum as `kind`; null unless it is exactly that shape and
 * re-encodes to the same bytes. Settings are read-only here (no encoder): its
 * shape is checked, and the validator reads the same fields.
 */
export function decodeDatum(kind, cbor) {
  try {
    if (kind === "settings") return decoders.settings(deserializeDatum(cbor))
    const value = decoders[kind](deserializeDatum(cbor))
    return serializeData(encoders[kind](value)) === cbor.toLowerCase() ? value : null
  } catch { return null }
}

/** bech32 -> { key, stake } | { script }. */
export function parseAddress(bech32) {
  const a = deserializeAddress(bech32)
  if (a.scriptHash) return { script: a.scriptHash }
  if (a.stakeScriptCredentialHash) return { key: a.pubKeyHash, stake: undefined, unsupported: true }
  return { key: a.pubKeyHash, stake: a.stakeCredentialHash || null }
}

/** { key, stake } | { script } -> bech32 on `net` (abi.mjs NETWORKS). */
export function toBech32(a, net) {
  if (net?.id !== 0 && net?.id !== 1) throw Error("address encoding needs a network")
  if (a.script) return serializeAddressObj(scriptAddress(a.script), net.id)
  return serializeAddressObj(a.stake ? pubKeyAddress(a.key, a.stake) : pubKeyAddress(a.key), net.id)
}

/**
 * Mesh UTxO -> plan input. The datum is decoded by the role the UTxO's draw
 * tokens imply (pot, node, verify) or, with none, as an order. `policy` is
 * the draw policy; the factory datum is decoded when `factory` matches.
 */
export function fromMesh(u, { policy, factory }) {
  const assets = {}
  let lovelace = 0n
  for (const { unit, quantity } of u.output.amount) {
    if (unit === "lovelace") lovelace = BigInt(quantity)
    else assets[unit] = BigInt(quantity)
  }
  const address = parseAddress(u.output.address)
  const names = Object.keys(assets).filter(x => x.startsWith(policy)).map(x => x.slice(56))
  let kind = null
  if (address.script === factory) kind = "factory"
  else if (address.script === policy) kind = names.length === 0 ? "order" : names[0].length === 48 ? "pot" : names[0].length === 52 ? "node" : names[0].length === 56 ? "verify" : null
  const datum = kind && u.output.plutusData ? decodeDatum(kind, u.output.plutusData) : null
  return { ref: { txHash: u.input.txHash, outputIndex: u.input.outputIndex }, address, lovelace, assets, datum, kind: datum ? kind : null }
}

/**
 * Whole-draw view from its live UTxOs: the pot, the live nodes (by h; `node`
 * is node 1, the root), verify states and orders. A node is believed only
 * under the token of its own h.
 */
export function drawState(utxos, drawId, policy = null) {
  const of = k => utxos.filter(u => u.kind === k && (u.datum.terms?.drawId ?? u.datum.drawId) === drawId)
  const [pot] = of("pot")
  const nodes = of("node")
    .filter(u => policy == null || u.assets[policy + nodeName(drawId, u.datum.h)] === 1n)
    .sort((a, b) => a.datum.h - b.datum.h)
  const byH = new Map(nodes.map(u => [u.datum.h, u]))
  const node = byH.get(1) ?? null
  const sold = nodes.reduce((a, u) => a + BigInt(u.datum.sold), 0n)
  const splits = nodes.filter(u => u.datum.split != null).length
  return {
    pot: pot ?? null, node, nodes, byH, verifies: of("verify"), orders: of("order"),
    sold: Number(sold), splits,
    prize: nodes.length ? prizeAt(nodes[0].datum.terms.price, sold, splits) : null,
  }
}
