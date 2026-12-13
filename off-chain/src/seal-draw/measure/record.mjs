// Offline instrumentation for pilot-bootstrap.test.ts. The test never uses RPC.
// The opt-in runner creates its own empty directory and checks the files
// again before sending unsigned synthetic transactions to the evaluator.
import assert from "node:assert/strict"
import { lstatSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Transaction } from "@meshsdk/core-cst"

function asOutput({ input, output }) {
  const value = { ada: { lovelace: 0 } }
  for (const { unit, quantity } of output.amount) {
    const n = Number(quantity)
    assert(Number.isSafeInteger(n) && n > 0)
    if (unit === "lovelace") value.ada.lovelace = n
    else (value[unit.slice(0, 56)] ??= {})[unit.slice(56)] = n
  }
  const u = { transaction: { id: input.txHash }, index: input.outputIndex, address: output.address, value }
  if (output.plutusData) u.datum = output.plutusData
  if (output.scriptRef) {
    // Mesh gives the [language, script] pair. The ledger reference is
    // CBOR tag 24 wrapping those bytes. This pilot uses a >255-byte V3 script.
    const pair = output.scriptRef
    const bytes = pair.length / 2
    assert(pair.startsWith("8203") && Number.isInteger(bytes) && bytes > 255 && bytes < 65536)
    u.script = "d81859" + bytes.toString(16).padStart(4, "0") + pair
  }
  return u
}

export function recorder(folder, mode, all, evaluate) {
  const st = lstatSync(folder)
  assert(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077))
  let index = 0
  return async cbor => {
    const tx = Transaction.fromCbor(cbor)
    assert(!tx.witnessSet().vkeys()?.size())
    const body = tx.body()
    const inputs = [body.inputs(), body.collateral(), body.referenceInputs()]
      .flatMap(s => s ? s.values() : []).map(x => x.transactionId() + "#" + x.index())
    const additionalUtxo = all().filter(({input:i}) => inputs.includes(i.txHash + "#" + i.outputIndex)).map(asOutput)
    assert.equal(inputs.length, additionalUtxo.length)
    const budget = await evaluate(cbor)
    assert(budget.length)
    return (job, signedBytes) => {
      const path = join(folder, mode + "-" + String(index++).padStart(3, "0") + ".json")
      writeFileSync(path, JSON.stringify({mode, job, cbor, additionalUtxo, budget, signedBytes}),
        { mode: 0o600, flag: "wx" })
    }
  }
}
