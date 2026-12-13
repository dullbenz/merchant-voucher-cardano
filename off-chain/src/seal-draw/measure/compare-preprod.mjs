// Explicit public Preprod phase-two checks for the isolated pilot replay.
// No submission, wallet or secret config. Never use a real participant file.
import assert from "node:assert/strict"
import { lstatSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { Transaction } from "@meshsdk/core-cst"
import { PREPROD, slotToPosix } from "../service/identity.ts"
import { PROVISIONAL_UNITS } from "../chain/mesh.mjs"
import { GUARD } from "../worker/worker.mjs"

const [flag, folder] = process.argv.slice(2)
assert(flag === "--evaluate-synthetic" && folder, "Pass --evaluate-synthetic and a fresh pilot replay directory")
const st = lstatSync(folder)
assert(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077))
const fixtures = readdirSync(folder).sort().map(name => {
  assert(/^(settle|refund)-[0-9]{3}\.json$/.test(name))
  const path = join(folder, name)
  const f = lstatSync(path)
  assert(f.isFile() && f.uid === process.getuid() && !(f.mode & 0o077) && f.size < 150_000)
  const row = JSON.parse(readFileSync(path, "utf8"))
  const tx = Transaction.fromCbor(row.cbor)
  const ws = tx.witnessSet()
  assert(!ws.vkeys()?.size() && !ws.bootstraps()?.size(), "unexpected witness")
  assert(row.additionalUtxo.every(u => u.address.startsWith("addr_test1")))
  assert(row.signedBytes > row.cbor.length / 2 && row.signedBytes <= 16384)
  return { ...row, declared:ws.redeemers().values(), hash:tx.getId() }
})
const count = fixtures.filter(x => x.job === "progress").length
assert(count > 0 && count + 4 <= 50)
const start = ["factory","create","fill","fill"]
assert.deepEqual(fixtures.map(x => x.job), [
  ...start,"refund","refund","close",
  ...start,"poll","merge","begin",...Array(count).fill("progress"),"settle","sweep","claim",
])

async function query(path, body) {
  const r = await fetch("https://preprod.koios.rest/api/v1/" + path, {
    redirect:"error", signal:AbortSignal.timeout(20_000), cache:"no-store",
    ...(body && { method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body) }),
  })
  const value = await r.json()
  if (!r.ok || value?.error) throw Error("Koios HTTP " + r.status + ", RPC " + value?.error?.code)
  return value
}

const [g] = await query("genesis")
const [b] = await query("blocks?block_height=eq." + PREPROD.pinnedBlock.height)
const [p] = await query("epoch_params?limit=1&select=protocol_major,max_tx_size,coins_per_utxo_size")
const [tip] = await query("tip")
assert(Number(g.networkmagic) === PREPROD.magic && Number(g.systemstart) === PREPROD.systemStart &&
  b.block_height === PREPROD.pinnedBlock.height && b.hash === PREPROD.pinnedBlock.hash &&
  Number(p.protocol_major) === 11 && Number(p.max_tx_size) === 16384 && Number(p.coins_per_utxo_size) === 4310 &&
  Number(slotToPosix(BigInt(tip.abs_slot))) === tip.block_time && Math.abs(Date.now() - tip.block_time*1000) < 180_000)
console.log("Preprod evaluator at height", tip.block_height, "with synthetic inputs")

let executions = 0
for (const {mode, job, cbor, hash, budget, declared, additionalUtxo, signedBytes} of fixtures) {
  const {result} = await query("ogmios", { jsonrpc:"2.0", method:"evaluateTransaction",
    params:{ transaction:{cbor}, additionalUtxo } })
  assert(Array.isArray(result) && result.length === budget.length && result.length === declared.length)
  let mem = 0, cpu = 0, declaredMem = 0, declaredCPU = 0
  const seen = new Set()
  for (const {validator:{purpose,index}, budget:{memory,cpu:steps}} of result) {
    assert(purpose === "spend" || purpose === "mint")
    const item = budget.find(x => x.tag === purpose && x.index === index)
    const d = declared.find(r => r.tag() === (purpose === "spend" ? 0 : 1) && Number(r.index()) === index)
    assert(item && d && !seen.has(item))
    seen.add(item)
    assert(Number.isSafeInteger(memory) && Number.isSafeInteger(steps) && memory > 0 && steps > 0)
    assert.equal(item.mem, memory)
    assert.equal(item.steps, steps)
    const units = d.exUnits()
    assert(Number(units.mem()) >= memory && Number(units.steps()) >= steps)
    mem += memory
    cpu += steps
    declaredMem += Number(units.mem())
    declaredCPU += Number(units.steps())
  }
  assert(declaredMem <= PROVISIONAL_UNITS.mem && declaredCPU <= PROVISIONAL_UNITS.steps)
  if (job === "progress") assert(mem <= GUARD.mem && cpu <= GUARD.cpu && signedBytes <= GUARD.bytes)
  executions += result.length
  console.log(JSON.stringify({mode, job, hash, signedBytes, mem, cpu, declaredMem, declaredCPU, redeemers:result.length}))
  await wait(1200)
}
console.log("Matched", executions, "script executions in", fixtures.length, "transactions, including", count, "proof checkpoints")
