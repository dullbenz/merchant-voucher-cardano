// Plan -> MeshJS 2.0.1 transaction parts (same part API the LotBill replays
// use). Planned outputs come first, in plan order; the builder adds fee inputs
// and change after them, so every index the validator checks is preserved.
// Nothing here signs or submits.
import { spend, mint, referenceInput, output, validity, guard, withdrawal, serializeData, serializeRewardAddress } from "@meshsdk/core"
import { toBech32 } from "./decode.mjs"

const data = x => ({ type: "CBOR", content: serializeData(x) })
const value = o => ({ lovelace: o.lovelace, ...o.assets })
const meshUtxo = u => u.mesh ?? u

/**
 * Provisional units per redeemer before the chain's own evaluation replaces
 * them, and the project's ceiling for a whole transaction: about half of
 * mainnet's per-transaction limits (16.5 M memory, 10 B steps), so a change
 * of protocol parameters or evaluator drift cannot strand a draw.
 */
export const PROVISIONAL_UNITS = { mem: 8_250_000, steps: 5_000_000_000 }

/** The ledger's per-transaction limit on mainnet (Preprod's is not lower). */
export const TX_LIMIT_UNITS = { mem: 16_500_000, steps: 10_000_000_000 }

/**
 * Before evaluation, every redeemer gets an equal share of the ledger's
 * per-transaction limit, so the provisional transaction is always buildable
 * whatever the number of redeemers. The evaluated units then replace these,
 * and the project ceiling (PROVISIONAL_UNITS) applies to the result.
 */
export function provisionalShare(plan) {
  const n = plan.spends.filter(s => s.redeemer !== null).length + (plan.mint ? 1 : 0) + (plan.verifier ? 1 : 0)
  const k = Math.max(1, n)
  return { mem: Math.floor(TX_LIMIT_UNITS.mem / k), steps: Math.floor(TX_LIMIT_UNITS.steps / k) }
}

/**
 * scripts: { draw: { reference: MeshUtxo }, verifier: { reference: MeshUtxo } }
 * — both are used through their deployed reference scripts. `net` is the
 * network (abi.mjs NETWORKS). units: optional per-redeemer budgets keyed
 * "spend:i" / "mint" / "withdraw".
 */
export function parts(plan, scripts, net, units = {}) {
  if (plan.network !== net?.name) throw Error("plan is for " + plan.network + ", not " + net?.name)
  const out = []
  const share = provisionalShare(plan)
  plan.spends.forEach((s, i) => {
    const utxo = meshUtxo(s.utxo)
    if (s.redeemer === null) out.push(spend.pubKey({ utxo }))
    else out.push(spend.plutus({ utxo, script: { reference: scripts.draw.reference }, redeemer: { data: data(s.redeemer), exUnits: units["spend:" + i] ?? share } }))
  })
  // The verifier runs as a zero withdrawal; it checks every Progress spend.
  if (plan.verifier) out.push(withdrawal.plutus({ rewardAddress: serializeRewardAddress(plan.verifier.hash, true, net.id), script: { reference: scripts.verifier.reference }, amount: 0n, redeemer: { data: data(plan.verifier.redeemer), exUnits: units.withdraw ?? share } }))
  for (const r of plan.reads) out.push(referenceInput({ utxo: meshUtxo(r) }))
  if (plan.mint) {
    const assets = Object.fromEntries(Object.entries(plan.mint.assets).map(([n, q]) => [n, BigInt(q)]))
    out.push(mint.plutus({ script: { reference: scripts.draw.reference }, policyId: plan.mint.policy, assets, redeemer: { data: data(plan.mint.redeemer), exUnits: units.mint ?? share } }))
  }
  for (const o of plan.outputs) {
    const spec = { address: toBech32(o.address, net), value: value(o) }
    if (o.datum) spec.datum = { type: "inline", data: data(o.datum) }
    out.push(output(spec))
  }
  for (const keyHash of plan.signers) out.push(guard.pubKey({ keyHash }))
  const w = slots(plan.validity, net)
  if (w.invalidBefore != null || w.invalidHereafter != null) out.push(validity(w))
  return out
}

/**
 * Validity in slots of `net`. invalidBefore is the first slot starting at or
 * after fromMs; invalidHereafter the last slot starting at or before untilMs,
 * so the script sees lower >= fromMs and an exclusive upper <= untilMs.
 */
export function slots({ fromMs, untilMs }, net) {
  const offset = slotOffset(net)
  const w = {}
  if (fromMs != null) w.invalidBefore = (BigInt(fromMs) + 999n) / 1000n - offset
  if (untilMs != null) w.invalidHereafter = BigInt(untilMs) / 1000n - offset
  if (w.invalidBefore != null && w.invalidHereafter != null && w.invalidHereafter <= w.invalidBefore) throw Object.assign(Error("validity window is empty"), { code: "wrong_phase" })
  return w
}
/** POSIX ms at which `slot` of `net` starts. */
export const slotStartMs = (slot, net) => (BigInt(slot) + slotOffset(net)) * 1000n

function slotOffset(net) {
  if (typeof net?.slotOffset !== "bigint") throw Error("slot conversion needs a network")
  return net.slotOffset
}
