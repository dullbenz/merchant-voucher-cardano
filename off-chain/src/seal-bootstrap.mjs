// One-time bootstrap for an empty disposable local chain. This command is
// separate from the service and the only one needing Yaci faucet access.
import { MeshWallet, TxBuilder, customNetwork, output } from "@meshsdk/core"
import { writeFileSync, readdirSync } from "node:fs"
import { dirname, join, isAbsolute } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { check, checkFee, configuration, endpoint, POLICY, privateDirectory, problem, withDevnet } from "./seal-poller.mjs"

async function init() {
  check(process.argv.length === 3 && process.argv[2] === "--init", "requires-explicit-init")
  const cfg = configuration(process.env, false)
  check(cfg, "expected-yaci-42")
  cfg.admin = endpoint(process.env.YACI_ADMIN_URL, "http:")
  const { LOTBILL_SEAL_KEY_FILE: key, LOTBILL_SEAL_STATE_DIR: dir } = process.env
  check(isAbsolute(key ?? "") && isAbsolute(dir ?? ""), "missing-paths")
  privateDirectory(dir)
  privateDirectory(dirname(key))
  check(!readdirSync(dir).length, "state-directory-not-empty")
  return withDevnet(cfg, async ({ provider, start, rpc, code }) => {
    const words = MeshWallet.brew()
    // Reserve this fresh state directory before doing anything at the faucet.
    writeFileSync(join(dir, "genesis"), String(start), { mode: 0o600, flag: "wx", flush: true })
    writeFileSync(key, words.join(" "), { mode: 0o600, flag: "wx", flush: true })
    async function fund(mnemonic, amounts) {
      const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: mnemonic } })
      await wallet.init()
      const changeAddress = await wallet.getChangeAddress()
      for (const amount of amounts) {
        for (let attempt = 0; ; attempt++) {
          try { await provider.addressTopup(changeAddress, amount); break } catch {
            check(attempt < 3, "test-faucet-unavailable")
            await wait(2500)
          }
        }
      }
      for (let i = 0; i < 35; i++) {
        const utxos = await provider.fetchAddressUTxOs(changeAddress)
        if (utxos.length >= amounts.length) return { wallet, payer: { changeAddress, utxos } }
        await wait(1000)
      }
      check(false, "funding-unconfirmed")
    }
    await fund(words, ["10", "40"])
    // Keep the reference away from the service's fee and collateral UTxOs.
    const { wallet, payer } = await fund(MeshWallet.brew(), ["120"])
    const network = customNetwork({ name: "devnet", magic: 42, systemStart: start, slotLengthMs: 1000, epochLength: 432000 })
    const builder = new TxBuilder({ provider, network, evaluator: null })
    const tx = await builder.build([output({
      address: payer.changeAddress, value: { lovelace: 85000000n }, scriptRef: { code, version: "V3" },
    })], { payer })
    checkFee(tx.fee)
    await tx.sign({ signers: wallet })
    const bytes = tx.signedTx.length / 2
    check(bytes <= 16384, "oversized-reference")
    const ref = tx.txHash + "#0"
    writeFileSync(join(dir, "reference"), ref + "\n", { mode: 0o600, flag: "wx", flush: true })
    const result = await rpc("submitTransaction", { transaction: { cbor: tx.signedTx } })
    check(result.transaction.id === tx.txHash, "reference-hash-mismatch")
    for (let i = 0; i < 35; i++) {
      await wait(1000)
      const [u] = await provider.fetchUTxOs(tx.txHash, 0).catch(() => [])
      if (u?.output.scriptRef && u.output.scriptHash === POLICY) {
        return { status: "ready", LOTBILL_SEAL_REFERENCE: ref, bytes, fee: Number(tx.fee) }
      }
    }
    check(false, "reference-unconfirmed")
  })
}

init().then(row => console.log(JSON.stringify(row))).catch(e => {
  console.error(JSON.stringify({ status: "error", reason: problem(e) }))
  process.exitCode = 1
})
