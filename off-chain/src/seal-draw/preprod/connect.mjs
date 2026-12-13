// Preprod-only runtime connection for the SealDraw setup and worker
// harness. The provider key is read from an explicit, owner-only env file and
// stays inside this process: it is never printed, written or returned, and
// every error that leaves this module is scrubbed of the key, the URL and its
// host. The chain identity is pinned (magic 1, system start, block 5,500,000)
// together with the parameters the builders assume; any mismatch fails closed.
// No test doubles: this module only talks to the real provider.
import { readFileSync, statSync } from "node:fs"
import { BlockfrostProvider } from "@meshsdk/core"

export const PINNED = Object.freeze({
  magic: 1,
  systemStart: 1654041600,
  block: { height: 5500000, hash: "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8" },
  protocolMajor: 11,
  maxTxSize: 16384,
  coinsPerUtxoByte: 4310,
})

/** Minimal KEY=value parser (no expansion, no export, no quotes beyond a matched pair). */
export function parseEnv(text) {
  const out = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (!m || line.trimStart().startsWith("#")) continue
    let v = m[2]
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1)
    out[m[1]] = v
  }
  return out
}

/** Owner-only check for a secret file or directory. */
export function ownerOnly(path) {
  const mode = statSync(path).mode & 0o777
  if (mode & 0o077) throw Error(`not owner-only (mode ${mode.toString(8)}): ${path}`)
}

/**
 * Opens the pinned Preprod provider from `envFile`. Returns { provider, scrub }.
 * `scrub(text)` removes the key, URL and host from any text before it is shown.
 */
export function openProvider(envFile) {
  if (!envFile) throw Error("an explicit --env-file is required")
  ownerOnly(envFile)
  const env = parseEnv(readFileSync(envFile, "utf8"))
  if ((env.CARDANO_NETWORK ?? "").trim() !== "preprod") throw Error("provider env: CARDANO_NETWORK is not preprod")
  const key = (env.DEMETER_API_KEY ?? "").trim()
  if (!/^[A-Za-z0-9_-]{8,}$/.test(key)) throw Error("provider env: DEMETER_API_KEY missing or malformed")
  const url = `https://${key}.cardano-preprod.blockfrost-m1.demeter.run/api/v0`
  const host = new URL(url).host
  const scrub = x => String(x).split(url).join("<provider>").split(host).join("<provider>").split(key).join("<key>")
  const inner = new BlockfrostProvider(url)
  // Every call goes through here so that no error can carry the key out.
  const wrap = name => async (...args) => {
    try { return await inner[name](...args) } catch (e) {
      const err = Error(scrub(e?.message ?? (typeof e === "object" ? JSON.stringify(e) : e)))
      if (typeof e?.name === "string") err.name = scrub(e.name)
      if (typeof e?.stack === "string") err.stack = scrub(e.stack)
      if (typeof e?.code === "string") err.code = scrub(e.code)
      err.status = e?.status ?? e?.response?.status
      throw err
    }
  }
  // Read and evaluate only. Submission is refused here: this harness never submits.
  const NO_SUBMIT = new Set(["submitTx", "onTxConfirmed"])
  const provider = new Proxy({}, {
    get(_t, name) {
      if (NO_SUBMIT.has(name)) return () => { throw Error("submission is disabled in the SealDraw setup harness") }
      if (typeof name !== "string" || typeof inner[name] !== "function") return undefined
      return wrap(name)
    },
    has: (_t, name) => !NO_SUBMIT.has(name) && typeof inner[name] === "function",
  })
  return { provider, scrub }
}

/** Identity and parameter checks; returns the rows and throws if any fails. */
export async function checkIdentity(provider) {
  const g = await provider.get("genesis")
  const pinned = await provider.get("blocks/" + PINNED.block.height)
  const pp = await provider.get("epochs/latest/parameters")
  const tip = await provider.get("blocks/latest")
  const rows = [
    ["network magic 1", Number(g.network_magic) === PINNED.magic],
    ["system start " + PINNED.systemStart, Number(g.system_start) === PINNED.systemStart],
    ["pinned block " + PINNED.block.height, pinned?.hash === PINNED.block.hash],
    ["protocol major " + PINNED.protocolMajor, Number(pp.protocol_major_ver) === PINNED.protocolMajor],
    ["max tx size " + PINNED.maxTxSize, Number(pp.max_tx_size) === PINNED.maxTxSize],
    ["coins per UTxO byte " + PINNED.coinsPerUtxoByte, Number(pp.coins_per_utxo_size) === PINNED.coinsPerUtxoByte],
  ]
  const failed = rows.filter(([, ok]) => !ok).map(([n]) => n)
  if (failed.length) throw Error("Preprod identity check failed: " + failed.join(", "))
  return { rows, tip: { slot: Number(tip.slot), height: Number(tip.height), hash: tip.hash, time: Number(tip.time) }, params: pp }
}
