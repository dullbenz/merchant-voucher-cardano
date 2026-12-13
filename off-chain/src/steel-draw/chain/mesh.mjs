// Plan -> MeshJS 2.0.1 transaction parts (same part API the LotBill replays
// use). Planned outputs come first, in plan order; the builder adds fee inputs
// and change after them, so every index the validator checks is preserved.
// Nothing here signs or submits.
import { spend, mint, referenceInput, output, validity, guard, serializeData } from "@meshsdk/core"
import { toBech32 } from "./decode.mjs"

const data = x => ({ type: "CBOR", content: serializeData(x) })
const value = o => ({ lovelace: o.lovelace, ...o.assets })
const meshUtxo = u => u.mesh ?? u

/** Conservative units used before the chain's own evaluation replaces them. */
export const PROVISIONAL_UNITS = { mem: 4_950_000, steps: 3_000_000_000 }

/**
 * scripts: { draw: { reference: MeshUtxo }, factory: { code } } — the draw
 * script is used through its deployed reference script; the factory runs
 * inline (1,932 bytes). units: optional per-redeemer budgets keyed "spend:i" / "mint".
 */
export function parts(plan, scripts, units = {}) {
  const out = []
  plan.spends.forEach((s, i) => {
    const utxo = meshUtxo(s.utxo)
    if (s.redeemer === null) out.push(spend.pubKey({ utxo }))
    else if (s.script === "factory") out.push(spend.plutus({ utxo, script: { code: scripts.factory.code, version: "V3" }, redeemer: { data: data(s.redeemer), exUnits: units["spend:" + i] ?? { mem: 600_000, steps: 250_000_000 } } }))
    else out.push(spend.plutus({ utxo, script: { reference: scripts.draw.reference }, redeemer: { data: data(s.redeemer), exUnits: units["spend:" + i] ?? PROVISIONAL_UNITS } }))
  })
  for (const r of plan.reads) out.push(referenceInput({ utxo: meshUtxo(r) }))
  if (plan.mint) {
    const assets = Object.fromEntries(Object.entries(plan.mint.assets).map(([n, q]) => [n, BigInt(q)]))
    out.push(mint.plutus({ script: { reference: scripts.draw.reference }, policyId: plan.mint.policy, assets, redeemer: { data: data(plan.mint.redeemer), exUnits: units.mint ?? PROVISIONAL_UNITS } }))
  }
  for (const o of plan.outputs) {
    const spec = { address: toBech32(o.address), value: value(o) }
    if (o.datum) spec.datum = { type: "inline", data: data(o.datum) }
    out.push(output(spec))
  }
  for (const keyHash of plan.signers) out.push(guard.pubKey({ keyHash }))
  const w = slots(plan.validity)
  if (w.invalidBefore != null || w.invalidHereafter != null) out.push(validity(w))
  return out
}

// Preprod: slot s starts at (s + 1655683200) * 1000 ms for every Shelley slot.
const PREPROD_SLOT_OFFSET = 1_655_683_200n

/**
 * Validity in slots. invalidBefore is the first slot starting at or after
 * fromMs; invalidHereafter the last slot starting at or before untilMs, so the
 * script sees lower >= fromMs and an exclusive upper <= untilMs.
 */
export function slots({ fromMs, untilMs }) {
  const w = {}
  if (fromMs != null) w.invalidBefore = (BigInt(fromMs) + 999n) / 1000n - PREPROD_SLOT_OFFSET
  if (untilMs != null) w.invalidHereafter = BigInt(untilMs) / 1000n - PREPROD_SLOT_OFFSET
  if (w.invalidBefore != null && w.invalidHereafter != null && w.invalidHereafter <= w.invalidBefore) throw Object.assign(Error("validity window is empty"), { code: "wrong_phase" })
  return w
}
export const slotStartMs = slot => (BigInt(slot) + PREPROD_SLOT_OFFSET) * 1000n
