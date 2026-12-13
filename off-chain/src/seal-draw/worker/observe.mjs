// Public read-only transport for the pilot monitor. No wallet, transaction
// evaluator or submission method. A submission process uses Blockfrost.
import { PREPROD } from "../service/identity.ts"

const check = ok => { if (!ok) throw Error("unverified Preprod observation") }
async function koios(path, body) {
  const r = await fetch("https://preprod.koios.rest/api/v1/" + path, {
    redirect: "error", signal: AbortSignal.timeout(8000), cache: "no-store",
    ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  })
  check(r.ok)
  const rows = await r.json()
  check(Array.isArray(rows))
  return rows
}

export function observer(m, query = koios) {
  const cache = new Map()
  async function one(path, ttl, body) {
    const last = cache.get(path)
    if (last && last.until > Date.now()) return last.row
    const rows = await query(path, body)
    check(rows.length === 1)
    if (ttl) cache.set(path, { until: Date.now() + ttl, row: rows[0] })
    return rows[0]
  }
  const addr = "addresses/" + m.drawAddress + "/utxos?count=100&page="
  return {
    async get(path) {
      if (path === "genesis") {
        const g = await one("genesis", 3600000)
        check(g.networkid === "Testnet" && Number(g.slotlength) === 1)
        return { network_magic:g.networkmagic, system_start:g.systemstart }
      }
      if (path === "blocks/" + PREPROD.pinnedBlock.height) {
        const b = await one("blocks?block_height=eq." + PREPROD.pinnedBlock.height, 3600000)
        return { height:b.block_height, hash:b.hash }
      }
      if (path === "epochs/latest/parameters") {
        const p = await one("epoch_params?limit=1&select=protocol_major,max_tx_size,coins_per_utxo_size", 60000)
        return { protocol_major_ver:p.protocol_major, max_tx_size:p.max_tx_size, coins_per_utxo_size:p.coins_per_utxo_size }
      }
      if (path === "blocks/latest") {
        const {txHash,outputIndex} = m.drawReferenceRef
        const u = await one("utxo_info", 60000, { _utxo_refs:[txHash + "#" + outputIndex], _extended:true })
        check(u.tx_hash === txHash && u.tx_index === outputIndex && u.is_spent === false &&
          u.reference_script?.hash === m.drawPolicy)
        const t = await one("tip", 0)
        check(t.era === "Conway" && t.block_height >= PREPROD.pinnedBlock.height)
        return { slot:t.abs_slot, hash:t.hash, time:t.block_time }
      }
      check(path.startsWith(addr))
      const page = Number(path.slice(addr.length))
      check(Number.isInteger(page) && page >= 1 && page <= 32)
      const rows = await query("address_utxos?order=tx_hash.asc,tx_index.asc&limit=100&offset=" + (page-1)*100,
        { _addresses:[m.drawAddress], _extended:true })
      check(rows.every(r => r.address === m.drawAddress && r.is_spent === false &&
        /^[a-f0-9]{64}$/.test(r.tx_hash) && Number.isSafeInteger(r.tx_index) && r.tx_index >= 0))
      return rows.map(r => ({ ...r, reference_script_hash:r.reference_script?.hash }))
    },
    toUTxO(r, txHash) {
      return {
        input:{txHash, outputIndex:r.tx_index},
        output:{address:r.address, plutusData:r.inline_datum?.bytes, dataHash:r.datum_hash,
          amount:[{unit:"lovelace", quantity:String(r.value)}, ...r.asset_list.map(a => ({
            unit:a.policy_id + (a.asset_name ?? ""), quantity:String(a.quantity),
          }))]},
      }
    },
  }
}
