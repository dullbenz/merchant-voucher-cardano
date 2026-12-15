// Checkpoint scheduler for SealDraw V3 verification, as pure data. Order:
// the Encode step (BQFC of y), discriminant primality hints (1024-bit),
// challenge primality hints (264-bit), then the prover's exponent chunks,
// ending in Done.
//
// `fits(candidate)` is supplied by the caller (a full build + evaluation of
// the Progress transaction against the live chain's limits); the scheduler
// widens or narrows prime steps until they fit and never changes a limit.
// Exponent chunks come fixed from the prover; one that does not fit stops the
// schedule with "no feasible chunk" (fail closed; nothing is retried).
import { spawnSync } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { C } from "./abi.mjs"

// chiavdf's HashPrime skips on average ~177 discriminant and ~92 challenge
// candidates; the expensive Miller–Rabin witnesses and the 32 accepted
// rounds take about a dozen prime steps, and the exponent about 12 chunks.
// 96 leaves room for unlucky draws inside the settlement window.
export const STEP_CEILING = 96
const here = dirname(fileURLToPath(import.meta.url))

/**
 * Runs chiavdf's prover (vdf/prove_v3.py) on a transcript root (hex) for T
 * iterations. No network. At the production T this takes hours on one core;
 * SD_PROVER_PYTHON names the Python that has chiavdf installed.
 */
export function prove(root, iterations, { python = process.env.SD_PROVER_PYTHON || "python3", timeoutMs } = {}) {
  if (!/^[0-9a-f]{64}$/.test(root)) throw Error("root must be 32 bytes")
  const t = BigInt(iterations)
  if (t < 1n || t >= 1n << 40n) throw Error("iterations out of range")
  const run = spawnSync(python, ["-B", resolve(here, "../../../vdf/prove_v3.py"), root, String(t)], { encoding: "utf8", maxBuffer: 4_000_000, timeout: timeoutMs })
  if (run.status !== 0) throw Error("prover failed: " + (run.stderr || run.error?.message || "").slice(-300))
  const proof = JSON.parse(run.stdout)
  if (proof.root !== root || BigInt(proof.iterations) !== t) throw Error("prover answered for another root or T")
  return proof
}

const pair = ([a, b]) => [BigInt(a), BigInt(b)]
/** Prover tuple [acc, bit, l, r, table] -> abi phase object. */
export function expPhase([acc, bit, l, r, table]) {
  return bit < 0 ? { kind: "done" } : { kind: "exp", acc: pair(acc), bit, l: BigInt(l), r: BigInt(r), table: table ? table.map(pair) : null }
}

/** The fields of the Verify state a proof fixes at Begin. */
export const beginFields = proof => {
  if (!/^[0-9a-f]{200}$/.test(proof.y_ser)) throw Error("y must be a 100-byte BQFC encoding")
  return { y: pair(proof.y), ySer: proof.y_ser, proof: pair(proof.pi), disc: BigInt(proof.d), ell: BigInt(proof.ell) }
}

const form = ([a, b]) => C(BigInt(a), BigInt(b))

/**
 * Returns the committed steps: [{ n, hints, next, kind }], `next` being the
 * phase after the step. Throws if the schedule needs more than STEP_CEILING
 * steps or a chunk cannot fit.
 */
export async function schedule(proof, fits) {
  const steps = []
  const commit = s => {
    if (steps.length + 1 > STEP_CEILING) throw Error(`verification ceiling of ${STEP_CEILING} steps exceeded`)
    steps.push(s)
  }
  // Encode: the verifier checks y_ser == BQFC(y); no hints.
  const encode = { kind: "encode", n: 0, hints: [], next: { kind: "disc", counter: 0, rounds: 0 } }
  if (!(await fits(encode))) throw Error("no feasible encode step")
  commit(encode)
  for (const width of [1024, 264]) {
    const list = proof.hints[width].map(BigInt)
    const count = list.length
    const kind = width === 1024 ? "disc" : "ell"
    const limit = count + 32
    const phase = at => at === limit
      ? (kind === "disc" ? { kind: "ell", counter: 0, rounds: 0 } : expPhase(proof.chunks[0].start))
      : { kind, counter: Math.min(at, count), rounds: Math.max(0, at - count) }
    const candidate = (i, j) => ({ kind, n: Math.max(0, j - Math.max(i, count)), hints: list.slice(i, j), next: phase(j) })
    let i = 0
    while (i < limit) {
      // First guess from the demo's cost estimate, then measured.
      let end = i, cost = 170_000_000
      while (end < limit) {
        const price = end >= count ? 286_000_000 : list[end] < 0n ? 300_000_000 : 10_000_000
        if (width === 1024 && cost + price > 2_820_000_000) break
        cost += price
        end++
      }
      let c = candidate(i, end)
      while (!(await fits(c)) && end > i + 1) c = candidate(i, --end)
      if (!(await fits(c))) throw Error("no feasible prime step at " + kind + " " + i)
      while (end < limit) {
        const wider = candidate(i, end + 1)
        if (!(await fits(wider))) break
        c = wider
        end++
      }
      commit(c)
      i = end
    }
  }
  for (const chunk of proof.chunks) {
    const ops = chunk.ops.map(([out, hint]) => C(form(out), C(...hint.map(BigInt))))
    const digits = chunk.codes.map(BigInt)
    const c = { kind: "exp", n: digits.length, hints: [digits, ops], next: expPhase(chunk.out) }
    if (!(await fits(c))) throw Error("no feasible chunk at bit " + chunk.start[1])
    commit(c)
  }
  if (steps.at(-1)?.next.kind !== "done") throw Error("schedule does not end in Done")
  return steps
}
