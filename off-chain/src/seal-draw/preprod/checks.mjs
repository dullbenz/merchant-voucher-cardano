// Pure checks shared by the setup signing hook and the chain verifier. They
// read the transaction BYTES, never the JSON fields that describe them, and
// compare them with what the setup plan declared. No I/O here.
import { deserializeTx, resolveTxHash } from "@meshsdk/core-cst"
import { deserializeAddress } from "@meshsdk/core"
import { SETUP_STEPS, SETUP_DEPTH } from "../chain/manifest.mjs"

export const STEPS = SETUP_STEPS
export const CONFIRM_DEPTH = SETUP_DEPTH
/** A signature needs at least this much validity left; less means rebuild. */
export const MIN_TTL_SLOTS = 600

const ref = i => `${i.transactionId()}#${i.index()}`
const str = v => (v === undefined || v === null ? null : String(v))

/** Normalised body of a transaction from its CBOR. */
export function parseBody(cborHex) {
  const b = deserializeTx(cborHex).body()
  const ma = m => m ? Object.fromEntries([...m.entries()].map(([u, q]) => [u, String(q)])) : {}
  return {
    txHash: resolveTxHash(cborHex),
    inputs: b.inputs().values().map(ref),
    outputs: b.outputs().map((o, index) => ({
      index, address: o.address().toBech32(),
      value: { lovelace: String(o.amount().coin()), ...ma(o.amount().multiasset()) },
      datumHex: o.datum()?.asInlineData()?.toCbor() ?? null,
      datumHash: o.datum()?.asDataHash?.() ?? null,
      scriptHash: o.scriptRef()?.hash() ?? null,
    })),
    fee: String(b.fee()),
    mint: ma(b.mint()),
    requiredSigners: (b.requiredSigners()?.values() ?? []).map(k => k.value()),
    collateral: (b.collateral()?.values() ?? []).map(ref),
    totalCollateral: str(b.totalCollateral()),
    collateralReturn: b.collateralReturn() ? { address: b.collateralReturn().address().toBech32(), lovelace: String(b.collateralReturn().amount().coin()) } : null,
    invalidBefore: str(b.validityStartInterval()),
    invalidHereafter: str(b.ttl()),
    withdrawals: b.withdrawals()?.size ?? 0,
    certificates: b.certs()?.size() ?? 0,
  }
}

const sameValue = (a, b) => {
  const ka = Object.keys(a).sort(), kb = Object.keys(b).sort()
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && String(a[k]) === String(b[k]))
}

/**
 * Checks an artifact's bytes against its own declarations and the plan.
 * Returns { body, problems[] }; an empty list means the bytes are exactly
 * what the artifact says, and every `expect` entry is an output of it.
 */
export function checkArtifact(a, { bootstrapAddress, carrierAddress }) {
  const problems = []
  const fail = m => problems.push(m)
  if (!STEPS.includes(a.step)) fail("unknown step " + a.step)
  let body
  try { body = parseBody(a.unsignedCborHex) } catch (e) { return { body: null, problems: ["bytes do not decode: " + e.message] } }
  if (body.txHash !== a.txHash) fail(`body hash ${body.txHash} differs from declared ${a.txHash}`)
  if (body.fee !== String(a.fee)) fail(`fee ${body.fee} differs from declared ${a.fee}`)
  if (JSON.stringify(body.inputs) !== JSON.stringify(a.inputs)) fail("inputs differ from declared")
  if (body.withdrawals || body.certificates) fail("unexpected withdrawals or certificates")
  if (body.outputs.length !== a.outputs.length) fail("output count differs from declared")
  body.outputs.forEach((o, i) => {
    const d = a.outputs[i]
    if (!d || o.address !== d.address || !sameValue(o.value, d.value)) fail(`output ${i} differs from declared`)
    if (d && (o.datumHex ?? null) !== (d.datumHex ?? null)) fail(`output ${i} datum differs from declared`)
  })
  for (const [r, e] of Object.entries(a.expect ?? {})) {
    const [h, ix] = r.split("#")
    const o = body.outputs[Number(ix)]
    if (h !== body.txHash || !o) { fail(`expected output ${r} is not in this transaction`); continue }
    if (o.address !== e.address || o.value.lovelace !== String(e.lovelace)) fail(`expected output ${r}: address or lovelace differs`)
    if (e.unit && o.value[e.unit] !== "1") fail(`expected output ${r}: token ${e.unit} missing`)
    if (e.unit && Object.keys(o.value).length !== 2) fail(`expected output ${r}: extra assets`)
    if (e.datumHex !== undefined && o.datumHex !== e.datumHex) fail(`expected output ${r}: datum differs`)
    if (e.referenceScriptHash && o.scriptHash !== e.referenceScriptHash) fail(`expected output ${r}: reference script differs`)
  }
  // The draw reference script goes only to the dedicated carrier address, and only in S3.
  const scripted = body.outputs.filter(o => o.scriptHash)
  if (a.step === "S3-draw-carrier") {
    const e = Object.entries(a.expect ?? {})
    if (!carrierAddress) fail("S3 needs the dedicated carrier address as a verification target")
    else if (e.length !== 1 || e[0][1].address !== carrierAddress || !e[0][1].referenceScriptHash) fail("S3 must place the reference script at the carrier address")
    if (scripted.length !== 1 || scripted[0].address !== carrierAddress) fail("S3 reference script output is not exactly one, at the carrier address")
    if (carrierAddress && deserializeAddress(carrierAddress).pubKeyHash === deserializeAddress(bootstrapAddress).pubKeyHash) fail("carrier address uses the bootstrap key")
  } else if (scripted.length) fail("only S3 may carry a reference script")
  // Every non-expected output is ADA-only change back to the bootstrap key.
  body.outputs.forEach((o, i) => {
    if (Object.keys(a.expect ?? {}).includes(`${body.txHash}#${i}`)) return
    if (o.address !== bootstrapAddress || Object.keys(o.value).length !== 1 || o.datumHex || o.scriptHash) fail(`output ${i} is not ADA-only change to the bootstrap key`)
  })
  if (body.collateralReturn && body.collateralReturn.address !== bootstrapAddress) fail("collateral return is not to the bootstrap key")
  // Signers: only the bootstrap key, through the inputs' payment key or required_signers.
  const key = deserializeAddress(bootstrapAddress).pubKeyHash
  for (const s of body.requiredSigners) if (s !== key) fail("required signer is not the bootstrap key: " + s)
  if (a.step === "S1-settings-launch" && body.invalidHereafter !== null) fail("S1 must have no validity bound")
  if (a.step === "S2-factory-bootstrap" && (body.invalidBefore === null || body.invalidHereafter === null)) fail("S2 needs both validity bounds")
  return { body, problems }
}

/** The key hashes that must sign: payment keys of inputs and collateral, plus required signers. */
export function neededKeys(body, inputAddresses) {
  const keys = new Set(body.requiredSigners)
  for (const a of inputAddresses) {
    const d = deserializeAddress(a)
    if (!d.pubKeyHash) throw Error("an input is not at a key address")
    keys.add(d.pubKeyHash)
  }
  return [...keys].sort()
}

/**
 * Classifies one setup transaction from chain readback. `tx` is
 * provider txs/<hash> (null when unknown), `utxos` txs/<hash>/utxos.
 * Confirmed requires depth >= 3, a valid contract, the exact fee and inputs,
 * and every output equal to the body. Anything else is not confirmed.
 */
export function classifyChain(body, { tx, utxos, tip, inputsSpentElsewhere = false }) {
  if (!tx) {
    const expired = body.invalidHereafter !== null && Number(tip.slot) >= Number(body.invalidHereafter)
    if (expired && !inputsSpentElsewhere) return { status: "expired", reason: "validity passed and not on chain; inputs unspent: rebuild" }
    if (inputsSpentElsewhere) return { status: "conflict", reason: "an input was spent by another transaction" }
    return { status: "not_seen", reason: "not on chain at tip " + tip.slot }
  }
  const depth = Number(tip.height) - Number(tx.block_height) + 1
  const base = { depth, block: tx.block, slot: String(tx.slot), height: Number(tx.block_height) }
  if (tx.valid_contract === false) return { ...base, status: "failed", reason: "phase-2 failure on chain: collateral consumed" }
  const problems = []
  if (String(tx.fees) !== body.fee) problems.push(`fee on chain ${tx.fees} != ${body.fee}`)
  const ins = (utxos?.inputs ?? []).filter(i => !i.collateral && !i.reference).map(i => `${i.tx_hash}#${i.output_index}`).sort()
  if (JSON.stringify(ins) !== JSON.stringify([...body.inputs].sort())) problems.push("inputs on chain differ")
  const outs = (utxos?.outputs ?? []).filter(o => !o.collateral)
  if (outs.length !== body.outputs.length) problems.push("output count on chain differs")
  for (const o of body.outputs) {
    const c = outs.find(x => x.output_index === o.index)
    if (!c) { problems.push(`output ${o.index} missing on chain`); continue }
    const v = Object.fromEntries(c.amount.map(a => [a.unit, String(a.quantity)]))
    if (c.address !== o.address || !sameValue(v, o.value)) problems.push(`output ${o.index} differs on chain`)
    if ((c.inline_datum ?? null) !== (o.datumHex ?? null)) problems.push(`output ${o.index} datum differs on chain`)
    if ((c.reference_script_hash ?? null) !== (o.scriptHash ?? null)) problems.push(`output ${o.index} reference script differs on chain`)
  }
  if (problems.length) return { ...base, status: "mismatch", reason: problems.join("; ") }
  if (depth < CONFIRM_DEPTH) return { ...base, status: "included", reason: `depth ${depth} < ${CONFIRM_DEPTH}` }
  return { ...base, status: "confirmed", spent: Object.fromEntries(outs.map(o => [o.output_index, o.consumed_by_tx ?? null])) }
}
