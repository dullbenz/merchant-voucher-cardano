// Next verification step from the LIVE checkpoint.
// The on-chain Verify state is authoritative: another worker may have used
// other step sizes, so the next step is derived from the phase the chain
// holds, never from a cached schedule. An exponent checkpoint is first
// checked against the proof's canonical walk with the prover's checked split
// arithmetic (vdf/exponent.py --split);
// a state off that walk stops the worker. The guard is the caller's `fits`;
// it is never loosened here.
//
// Step size: the largest candidate is probed first (one evaluation in the
// usual case); otherwise a binary search keeps the greatest span that measured
// safe. Evaluations per step are capped. Cost is assumed to grow with the span.
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { serializeData } from "@meshsdk/core"
import { proverSplit } from "../../exp-steps.mjs"
import { C, phase as phaseData } from "./abi.mjs"
import { expPhase } from "./steps.mjs"

const here = dirname(fileURLToPath(import.meta.url))
export const PROVER = resolve(here, "../../../vdf/exponent.py")
export const OP_CAP = 34
export const DEFAULT_MAX_EVALUATIONS = 8

export class OffCanonical extends Error {}
export class NoFeasibleStep extends Error {}
export class EvaluationBudget extends Error {}

const samePhase = (a, b) => serializeData(phaseData(a)) === serializeData(phaseData(b))
const pairStr = ([a, b]) => [String(a), String(b)]
/** abi exp phase -> prover checkpoint tuple. */
export const tupleOf = ph => [pairStr(ph.acc), Number(ph.bit), String(ph.l), String(ph.r), ph.table ? ph.table.map(pairStr) : null]

const form = ([a, b]) => C(BigInt(a), BigInt(b))
export function expCandidate(chunk) {
  const ops = chunk.ops.map(([out, hint]) => C(form(out), C(...hint.map(BigInt))))
  const digits = chunk.codes.map(BigInt)
  return { kind: "exp", n: digits.length, hints: [digits, ops], next: expPhase(chunk.out) }
}

/** Signed digits for bits 264..0, in that order, from the proof's canonical chunks. */
function digitsOf(proof) {
  const all = proof.chunks.flatMap(c => c.codes.map(Number))
  if (all.length !== 265) throw new OffCanonical("proof chunks do not cover 265 digits")
  return all
}

/** Most digits from `bit` that the prover's 34-operation packing allows (at least 1). */
export function maxDigits(proof, bit) {
  const codes = digitsOf(proof)
  let ops = bit === 264 ? 2 : 0, k = 0
  for (let b = bit; b >= 0; b--) {
    const cost = 1 + (codes[264 - b] !== 4 ? 1 : 0)
    if (ops + cost > OP_CAP) break
    ops += cost
    k++
  }
  return Math.max(1, k)
}

/**
 * Greatest x in [lo, hi] with fitsAt(x), probing hi first, then a binary
 * search. Throws NoFeasibleStep when nothing fits.
 */
export async function greatestFit(lo, hi, fitsAt) {
  if (await fitsAt(hi)) return hi
  let good = null, a = lo, b = hi - 1
  while (a <= b) {
    const mid = Math.floor((a + b + 1) / 2)
    if (await fitsAt(mid)) { good = mid; a = mid + 1 } else b = mid - 1
  }
  if (good === null) throw new NoFeasibleStep("no feasible step: even the smallest span exceeds the guard")
  return good
}

/**
 * The next step from the live phase. `fits(candidate)` measures a candidate
 * (only Mesh's typed provisional-budget refusal means a smaller span may
 * fit; other errors propagate and stop the worker). `split` defaults to the prover; tests may inject the same contract.
 */
export async function nextStep(proof, live, fits, { maxEvaluations = DEFAULT_MAX_EVALUATIONS, split = proverSplit(PROVER, proof) } = {}) {
  let evaluations = 0
  const measured = new Map()
  const measure = async (key, c) => {
    if (measured.has(key)) return measured.get(key)
    if (++evaluations > maxEvaluations) throw new EvaluationBudget(`evaluation budget of ${maxEvaluations} exhausted`)
    let ok
    try { ok = await fits(c) }
    catch (error) {
      // Mesh rejects an otherwise measured script before returning its units
      // when they exceed the provisional redeemer allocation. This is not a
      // validator rejection. Only this typed error is safe to shrink on.
      if (error?.code !== "EXUNITS_TOO_LOW") throw error
      ok = false
    }
    measured.set(key, ok)
    return ok
  }

  if (live.kind === "done") throw new OffCanonical("verification already done")
  if (live.kind === "encode") {
    const c = { kind: "encode", n: 0, hints: [], next: { kind: "disc", counter: 0, rounds: 0 } }
    if (!(await measure("encode", c))) throw new NoFeasibleStep("no feasible step: the encode step exceeds the guard")
    return { candidate: c, evaluations }
  }
  if (live.kind === "disc" || live.kind === "ell") {
    const width = live.kind === "disc" ? 1024 : 264
    const list = proof.hints[width].map(BigInt)
    const count = list.length, limit = count + 32
    const counter = Number(live.counter), rounds = Number(live.rounds)
    if (!(counter >= 0 && counter <= count && rounds >= 0 && rounds < 32 + 1 && (rounds === 0 || counter === count))) throw new OffCanonical(`${live.kind} checkpoint ${counter}/${rounds} is not on this proof's walk`)
    const i = counter + rounds
    if (i >= limit) throw new OffCanonical(`${live.kind} checkpoint past its last step`)
    const phase = at => at === limit
      ? (live.kind === "disc" ? { kind: "ell", counter: 0, rounds: 0 } : expPhase(proof.chunks[0].start))
      : { kind: live.kind, counter: Math.min(at, count), rounds: Math.max(0, at - count) }
    const candidate = j => ({ kind: live.kind, n: Math.max(0, j - Math.max(i, count)), hints: list.slice(i, Math.min(j, count)), next: phase(j) })
    // Bound the *cost* of the whole first probe. Doubling the span of a
    // cheap prefix can include many expensive rounds. Target below the
    // worker guard (4.8 B steps); estimates are not acceptance.
    // Every selected candidate must still be measured under the worker guard.
    // Extra rounds (after the hints) cost about 390 M steps each at 1,024 bits
    // and about 100 M at 264 bits (devnet replay, cardano-node 11): priced per
    // width so the cheap ell rounds are not cut to the disc round count.
    const roundPrice = live.kind === "disc" ? 286_000_000 : 100_000_000
    let end = i, cost = 170_000_000
    while (end < limit) {
      const price = end >= count ? roundPrice : list[end] < 0n ? 300_000_000 : 10_000_000
      if (cost + price > 2_700_000_000) break
      cost += price
      end++
    }
    // One high probe and seven binary probes can distinguish at most 128 spans.
    const hi = Math.min(limit, i + 128, Math.max(i + 1, end))
    const j = await greatestFit(i + 1, hi, j => measure("p" + j, candidate(j)))
    return { candidate: candidate(j), evaluations }
  }

  // Exponent: the live checkpoint must be the canonical state at its bit.
  const bit = Number(live.bit)
  const first = proof.chunks[0].start
  const canonical = bit === 264 ? expPhase(first) : expPhase(split(proof.chunks[0], [264 - bit]).at(-1).out)
  if (!samePhase(canonical, live)) throw new OffCanonical(`exponent checkpoint at bit ${bit} is not this proof's canonical state`)
  const start = tupleOf(live)
  const chunkFor = k => {
    const parts = split({ start }, [k])
    if (parts.length !== 1 || JSON.stringify(parts[0].start) !== JSON.stringify(start) || parts[0].codes.length !== k) throw new OffCanonical("split did not resume at the live checkpoint")
    return expCandidate(parts[0])
  }
  const k = await greatestFit(1, Math.min(bit + 1, maxDigits(proof, bit)), k => measure("e" + k, chunkFor(k)))
  return { candidate: chunkFor(k), evaluations }
}
