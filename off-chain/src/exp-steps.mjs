// Exponent verification steps for the local devnet test replays (TEST-ONLY;
// spec/settle.md section 11). The prover packs the signed exponent greedily
// into chunks of at most 34 group operations, and that packing is kept when it
// fits. A chunk whose evaluated budget exceeds the guard is halved by digit
// count and each half is evaluated in turn; the halves must start at the
// chunk's start, end at its end and carry exactly its digits. A chunk of one
// digit that still exceeds the guard is irreducible and fails. Evaluation
// errors are never retried. The limits themselves are not changed here.
import { spawnSync } from "node:child_process"

// [measured key, guard key, name]
const LIMITS = [["mem", "mem", "memory"], ["cpu", "cpu", "cpu"], ["size", "bytes", "size"]]

/** Which guard limits a measured step exceeds, e.g. "memory 4725000 > 4720000". */
export function overGuard(u, guard) {
  for (const [k, g] of LIMITS) {
    if (!Number.isFinite(guard[g])) throw Error("exponent steps: guard " + g + " missing")
    if (!Number.isFinite(u?.[k])) throw Error("exponent steps: measured " + k + " missing")
  }
  return LIMITS.filter(([k, g]) => u[k] > guard[g]).map(([k, g, name]) => name + " " + u[k] + " > " + guard[g]).join(", ")
}
const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s")

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** Fails unless parts are, in order, an exact split of chunk. */
export function checkSplit(chunk, parts, counts) {
  const ok = parts.length === counts.length && parts.length >= 2
    && same(parts[0].start, chunk.start) && same(parts.at(-1).out, chunk.out)
    && parts.every((p, i) => p.codes.length === counts[i] && (i === 0 || same(parts[i - 1].out, p.start)))
    && same(parts.flatMap(p => p.codes), chunk.codes)
  if (!ok) throw Error("exponent split of bits " + chunk.start[1] + ".." + chunk.out[1] + " does not reproduce the chunk")
}

/**
 * Runs the exponent chunks in canonical order.
 *   measure(chunk) → { mem, cpu, size }: evaluates the step; its errors propagate.
 *   split(chunk, counts) → the chunks for exactly those digit counts, or null
 *     when splitting is not allowed (then an over-budget chunk fails as before).
 *   commit(chunk, u): submits the step.
 *   note(record): receives one record per over-budget chunk.
 */
export async function runExpSteps(chunks, { guard, measure, split, commit, note }) {
  const queue = [...chunks]
  while (queue.length) {
    const chunk = queue.shift()
    const u = await measure(chunk)
    const reason = overGuard(u, guard)
    if (!reason) { await commit(chunk, u); continue }
    const m = chunk.codes.length
    const record = { bits: [chunk.start[1], chunk.out[1]], digits: m, ops: chunk.ops.length, mem: u.mem, cpu: u.cpu, size: u.size, reason }
    const counts = [Math.ceil(m / 2), Math.floor(m / 2)]
    const parts = m >= 2 && split ? await split(chunk, counts) : null
    if (!parts) {
      note({ ...record, outcome: m < 2 ? "irreducible" : "not split" })
      throw Error("no feasible chunk: exponent bits " + record.bits.join("..") + " (" + plural(m, "digit") + ", " + plural(record.ops, "operation") + "): " + reason + (m < 2 ? "; one digit cannot be split" : ""))
    }
    checkSplit(chunk, parts, counts)
    note({ ...record, outcome: "split", into: parts.map(p => [p.start[1], p.out[1]]) })
    queue.unshift(...parts)
  }
}

/** split() backed by the prover's --split mode (standard-library Python). */
export function proverSplit(script, proof) {
  return (chunk, counts) => {
    const input = JSON.stringify({ d: proof.d, ell: proof.ell, y: proof.y, pi: proof.pi, iterations: proof.iterations, start: chunk.start, counts })
    const run = spawnSync("python3", ["-B", script, "--split"], { input, encoding: "utf8", maxBuffer: 4000000 })
    if (run.status !== 0) throw Error("exponent split failed: " + run.stderr)
    return JSON.parse(run.stdout)
  }
}
