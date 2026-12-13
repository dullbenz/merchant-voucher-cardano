// Closed TEST-ADA demo on Preprod (spec/settle.md, section 12).
//
//   node src/demo-preprod.mjs check   read-only: Preprod identity and the
//                                     funder balance against the bound
//   node src/demo-preprod.mjs run     the demo itself; refuses unless
//                                     LOTBILL_PREPROD_GO is the C2 go token
//   node src/demo-preprod.mjs preflight  read-only: reconstruct the stopped
//                                     run (LOTBILL_RESUME_EVIDENCE) from chain
//                                     and evaluate, never submit, the next steps
//   node src/demo-preprod.mjs resume  continue the stopped run on the same
//                                     identity; needs a new C2 go token
//
// run and resume take an exclusive lock (LOTBILL_RUN_LOCK). It is removed
// only after a run that ends cleanly; after a failure it stays, so a second
// run never starts on uncertainty.
//
// Server-side only. The provider file (LOTBILL_PROVIDER_ENV) holds
// CARDANO_NETWORK=preprod and DEMETER_API_KEY; neither the key nor the
// provider URL is printed or written. Keys come from LOTBILL_PREPROD_KEYS
// (disposable, owner-only files); no mnemonic is printed or written here.
import { readFileSync, mkdirSync, writeFileSync, statSync, openSync, closeSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { parse } from "dotenv"
import { BlockfrostProvider, MeshWallet } from "@meshsdk/core"
import { runDemoReplay, PREPROD_IDENTITY, FUNDER_MIN } from "./demo-replay.mjs"

const providerFile = process.env.LOTBILL_PROVIDER_ENV ?? ""
const keysDir = process.env.LOTBILL_PREPROD_KEYS ?? ""
if (!providerFile || !keysDir) throw Error("set LOTBILL_PROVIDER_ENV and LOTBILL_PREPROD_KEYS")
for (const p of [providerFile, keysDir]) {
  if ((statSync(p).mode & 0o077) !== 0) throw Error("not owner-only: " + p)
}
const env = parse(readFileSync(providerFile))
if ((env.CARDANO_NETWORK ?? "").trim() !== "preprod") throw Error("provider file: CARDANO_NETWORK is not preprod")
const key = (env.DEMETER_API_KEY ?? "").trim()
if (!key) throw Error("provider file: no provider key")
const url = `https://${key}.cardano-preprod.blockfrost-m1.demeter.run/api/v0`
const host = new URL(url).host
const scrub = x => String(x).split(url).join("<provider>").split(host).join("<provider>").split(key).join("<key>")
const blueprint = resolve("../blueprint/plutus.json")

async function check() {
  const provider = new BlockfrostProvider(url)
  const g = await provider.get("genesis")
  const pinned = await provider.get("blocks/" + PREPROD_IDENTITY.height)
  const pp = await provider.get("epochs/latest/parameters")
  const words = readFileSync(resolve(keysDir, "funder.mnemonic"), "utf8").trim().split(/\s+/)
  const w = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } })
  await w.init()
  const address = await w.getChangeAddress()
  const utxos = await provider.fetchAddressUTxOs(address)
  const lovelace = utxos.reduce((n, u) => n + BigInt(u.output.amount.find(x => x.unit === "lovelace")?.quantity ?? 0), 0n)
  const rows = [
    ["network magic 1", Number(g.network_magic) === 1],
    ["system start", Number(g.system_start) === PREPROD_IDENTITY.systemStart],
    ["pinned block " + PREPROD_IDENTITY.height, pinned.hash === PREPROD_IDENTITY.hash],
    ["protocol 11, 16,384 B, 4,310 per byte", Number(pp.protocol_major_ver) === 11 && Number(pp.max_tx_size) === 16384 && Number(pp.coins_per_utxo_size) === 4310],
    [`funder holds at least ${FUNDER_MIN} tADA (has ${Number(lovelace) / 1e6})`, lovelace >= BigInt(FUNDER_MIN) * 1000000n],
  ]
  for (const [name, ok] of rows) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`)
  console.log("funder address (public): " + address)
  return rows.every(([, ok]) => ok)
}

const resumeEvidence = () => {
  const p = process.env.LOTBILL_RESUME_EVIDENCE ?? ""
  if (!p) throw Error("set LOTBILL_RESUME_EVIDENCE to the stopped run's evidence")
  return JSON.parse(readFileSync(p, "utf8"))
}
const lockPath = process.env.LOTBILL_RUN_LOCK ?? resolve("build/preprod.lock")
function lock() {
  try { closeSync(openSync(lockPath, "wx", 0o600)) } catch { throw Error("another run holds the lock, or a failed run left it: " + lockPath) }
}

async function preflight() {
  const ev = await runDemoReplay({ mode: "preprod", blueprint, preprod: { url, keysDir }, resume: resumeEvidence(), preflight: true, onRow: () => {} })
  mkdirSync("build", { recursive: true })
  writeFileSync(`build/demo-preprod-preflight-${Date.now()}.json`, JSON.stringify(ev, null, 2))
  console.log(JSON.stringify({ refundFixture: ev.refundFixture, preflight: ev.preflight, policy: ev.policy, gate: ev.gate }, null, 2))
}

async function run(resume) {
  lock()
  const ev = await runDemoReplay({
    mode: "preprod",
    blueprint,
    resume,
    preprod: { url, keysDir, go: process.env.LOTBILL_PREPROD_GO ?? "" },
    onRow: r => console.log(JSON.stringify({ label: r.label, by: r.by, hash: r.hash, mem: r.mem, cpu: r.cpu, bytes: r.bytes, fee: r.fee, rejected: r.evalRejected })),
  })
  mkdirSync("build", { recursive: true })
  writeFileSync(`build/demo-preprod-${Date.now()}.json`, JSON.stringify(ev, null, 2))
  console.log("complete: " + ev.complete)
  if (ev.complete) rmSync(lockPath)
}

const cmd = process.argv[2]
try {
  if (cmd === "check") process.exit((await check()) ? 0 : 1)
  else if (cmd === "run") await run(undefined)
  else if (cmd === "preflight") await preflight()
  else if (cmd === "resume") await run(resumeEvidence())
  else throw Error("usage: demo-preprod.mjs check|run|preflight|resume")
} catch (e) {
  const partial = e?.evidence
  if (partial) { mkdirSync("build", { recursive: true }); writeFileSync(`build/demo-preprod-failed-${Date.now()}.json`, JSON.stringify(partial, null, 2)) }
  console.error("error: " + scrub(e?.message ?? e).slice(0, 600))
  process.exit(1)
}
