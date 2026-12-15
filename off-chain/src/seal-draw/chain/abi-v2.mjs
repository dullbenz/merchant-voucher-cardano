// SealDraw V2 ABI (TEST-ADA, Preprod only; spec/seal-draw-v2.md). Mirrors
// on-chain/lib/seal_draw/v2.ak. Datum, redeemer and encoding shapes are the
// pilot's (abi.mjs), reused unchanged; only the preset, the creator-chosen
// capacity and the factory datum differ.
import { PRESET, C, address, termsData } from "./abi.mjs"

/** Receipt names hold the zero-based index in 3 bytes: indexes 0 .. 2^24 - 1. */
export const MAX_TICKETS = 1n << 24n

export const PRESET_V2 = Object.freeze({
  id: 2, price: PRESET.price, receiptAda: PRESET.receiptAda, seed: PRESET.seed, potDeposit: PRESET.potDeposit,
  nodeDeposit: PRESET.nodeDeposit, verifyDeposit: PRESET.verifyDeposit, iterations: PRESET.iterations,
  saleMs: PRESET.saleMs, sealMs: PRESET.sealMs, timeoutMs: PRESET.timeoutMs,
})

/**
 * Capacity a creator may choose: an integer in [1, 2^24]. Omitted means no
 * creator cap (the encoding bound).
 */
export function capacityOf(maxIssued) {
  if (maxIssued == null || maxIssued === "") return MAX_TICKETS
  const s = String(maxIssued)
  if (!/^[1-9][0-9]{0,7}$/.test(s)) throw Error("capacity must be a whole number from 1 to " + MAX_TICKETS)
  const v = BigInt(s)
  if (v > MAX_TICKETS) throw Error("capacity must be a whole number from 1 to " + MAX_TICKETS)
  return v
}

export function presetTermsV2(drawId, creator, closeMs, maxIssued) {
  const close = BigInt(closeMs)
  return {
    drawId, creator, preset: PRESET_V2.id, price: PRESET_V2.price, receiptAda: PRESET_V2.receiptAda, seed: PRESET_V2.seed,
    potDeposit: PRESET_V2.potDeposit, nodeDeposit: PRESET_V2.nodeDeposit, iterations: PRESET_V2.iterations,
    maxIssued: capacityOf(maxIssued), close, sealEnd: close + PRESET_V2.sealMs, refundAt: close + PRESET_V2.timeoutMs,
  }
}

/** FactoryV2 {draw_policy, preset}: no counter, no deadline. */
export const factoryStateV2 = s => {
  if (!/^[0-9a-f]{56}$/.test(s.drawPolicy)) throw Error("draw policy must be 28 bytes")
  return C(s.drawPolicy, BigInt(PRESET_V2.id))
}

/** Same Terms encoding as the pilot; re-exported for V2 callers. */
export const termsDataV2 = termsData
export { address }
