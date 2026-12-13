// The local Yaci faucet spends shared inputs. Vitest files run in separate
// workers, so a Promise chain inside one file cannot serialize their requests.
// Only the combined devnet suite creates a private queue directory.
import { mkdirSync, readdirSync, rmdirSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { setTimeout as wait } from "node:timers/promises"

export async function faucetTurn(run, dir = process.env.LOTBILL_TEST_FAUCET_DIR) {
  if (!dir) return run()
  const ticket = process.hrtime.bigint().toString().padStart(24, "0") + "-" + randomUUID()
  const path = join(dir, ticket)
  mkdirSync(path, { mode: 0o700 })
  const active = join(dir, "!active")
  try {
    const limit = Date.now() + 120000
    for (;;) {
      if (readdirSync(dir).sort()[0] === ticket) {
        try { mkdirSync(active); break } catch (e) { if (e.code !== "EEXIST") throw e }
      }
      if (Date.now() > limit) throw Error("timed out waiting for the devnet test faucet")
      await wait(100)
    }
    try { return await run() } finally { rmdirSync(active) }
  } finally { rmdirSync(path) }
}

export function topupOnTestChain(provider, address, ada) {
  if (!process.env.LOTBILL_TEST_FAUCET_DIR) return provider.addressTopup(address, ada)
  return faucetTurn(async () => {
    const previous = (await provider.fetchAddressUTxOs(address)).length
    const result = await provider.addressTopup(address, ada)
    // Acknowledgement can precede indexing. Give the faucet's change time
    // to appear before the next worker requests the same inputs. A slow
    // indexer must never cause an automatic second payment.
    for (let i = 0; i < 20; i++) {
      await wait(250)
      const current = await provider.fetchAddressUTxOs(address).catch(() => [])
      if (current.length > previous) break
    }
    return result
  })
}
