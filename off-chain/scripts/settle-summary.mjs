// Summarise one settle replay evidence file (off-chain/build/settle-replay-*.json)
// by phase: transaction counts, peak and summed execution units, signed bytes
// and fees. Usage: node scripts/settle-summary.mjs <evidence.json>
import { readFileSync } from "node:fs"

const ev = JSON.parse(readFileSync(process.argv[2], "utf8"))
const rows = ev.log.filter((r) => r.hash)
const phase = (r) => {
  const l = r.label
  if (l.startsWith("prime-1024")) return "verify: D"
  if (l.startsWith("prime-264")) return "verify: ell"
  if (l.startsWith("exp-")) return "verify: exponent"
  if (l === "start") return "VerifyStart"
  if (l.startsWith("rival-start")) return "rival VerifyStart (extra)"
  if (l.startsWith("discard")) return "Discard (extra)"
  if (l.startsWith("settle-merge")) return "merge"
  if (l.startsWith("burn-losing")) return "burn losing receipt"
  if (l.startsWith("timeout")) return "timeout draw"
  if (l.startsWith("settle-order") || l.startsWith("settle-fill") || l === "settle-create") return "settle draw sale"
  return l
}
const groups = new Map()
for (const r of rows) {
  const g = groups.get(phase(r)) ?? { tx: 0, mem: 0, cpu: 0, peakMem: 0, peakCpu: 0, peakBytes: 0, fee: 0 }
  g.tx++; g.mem += r.mem; g.cpu += r.cpu; g.fee += r.fee
  g.peakMem = Math.max(g.peakMem, r.mem); g.peakCpu = Math.max(g.peakCpu, r.cpu); g.peakBytes = Math.max(g.peakBytes, r.bytes)
  groups.set(phase(r), g)
}
const count = (...ps) => ps.reduce((n, p) => n + (groups.get(p)?.tx ?? 0), 0)
const fee = (...ps) => ps.reduce((n, p) => n + (groups.get(p)?.fee ?? 0), 0)
const verify = ["verify: D", "verify: ell", "verify: exponent"]
const throughSettle = ["VerifyStart", ...verify, "settle"]
const throughPayout = [...throughSettle, "sweep", "claim"]
const mergeToReclaim = ["merge", ...throughPayout, "burn losing receipt", "reclaim"]
const ada = (l) => (l / 1e6).toFixed(6)
const out = {
  policy: ev.policy, scriptBytes: ev.scriptBytes, referenceTxBytes: rows.find((r) => r.label === "reference")?.bytes,
  root: ev.proof?.digest, candidateCounts: ev.proof?.counts, winner: ev.winner, verifySteps: ev.verifySteps,
  counts: { verifySteps: count(...verify), verifyStartThroughSettle: count(...throughSettle), throughPayout: count(...throughPayout), mergeToReclaim: count(...mergeToReclaim), extraRivalBeginsAndDiscards: count("rival VerifyStart (extra)", "Discard (extra)") },
  feesAda: { verification: ada(fee(...verify)), verifyStartThroughSettle: ada(fee(...throughSettle)), throughPayout: ada(fee(...throughPayout)), mergeToReclaim: ada(fee(...mergeToReclaim)), extras: ada(fee("rival VerifyStart (extra)", "Discard (extra)")), allIndexed: ada(rows.reduce((n, r) => n + r.fee, 0)) },
  peak: { mem: Math.max(...rows.map((r) => r.mem)), cpu: Math.max(...rows.map((r) => r.cpu)), bytes: Math.max(...rows.map((r) => r.bytes)) },
  indexedTransactions: rows.length, dryRejections: ev.log.filter((r) => r.evalRejected).map((r) => r.label),
  phases: Object.fromEntries([...groups].map(([k, g]) => [k, { ...g, feeAda: ada(g.fee) }])),
}
console.log(JSON.stringify(out, null, 2))
