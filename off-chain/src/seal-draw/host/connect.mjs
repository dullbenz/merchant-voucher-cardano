// Runtime connection for the SealDraw service, worker and setup, on the
// network the deployment names (mainnet or preprod). The provider key is read
// from an explicit, owner-only env file and stays inside this process: it is
// never printed, written or returned, and every error that leaves this module
// is scrubbed of the key, the URL and its host. Each network's identity is
// pinned (magic, system start, a block hash at a fixed height) together with
// the parameters the builders assume; any mismatch fails closed. No test
// doubles: this module only talks to the real provider.
import { readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute } from "node:path"
import { Agent } from "node:https"
import { BlockfrostProvider } from "@meshsdk/core"

/**
 * One pool of kept-alive TLS connections for every provider in the process:
 * a new connection costs about 0.37 s against Demeter, a reused one nothing.
 */
const KEEP_ALIVE = new Agent({ keepAlive: true, maxSockets: 32 })

/**
 * Pinned identity per network. The mainnet block was read from two
 * independent indexers (Koios and AdaStat, 2026-12-15): height 11,000,000,
 * slot 138,124,636, epoch 517.
 */
export const IDENTITIES = Object.freeze({
  preprod: Object.freeze({
    magic: 1, systemStart: 1654041600,
    block: Object.freeze({ height: 5500000, hash: "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8" }),
    protocolMajor: 11, maxTxSize: 16384, coinsPerUtxoByte: 4310,
  }),
  mainnet: Object.freeze({
    magic: 764824073, systemStart: 1506203091,
    block: Object.freeze({ height: 11000000, hash: "cf49f4799f903556912b567b15f9b848df80be1ddaeb0313302c3306cc55646e" }),
    protocolMajor: 11, maxTxSize: 16384, coinsPerUtxoByte: 4310,
  }),
})
export function identityOf(network) {
  const id = IDENTITIES[network]
  if (!id) throw Error("unknown network: expected mainnet or preprod")
  return id
}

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

/**
 * Owner-only check for a secret file or directory.
 *
 * One exception: a systemd credential (LoadCredential=). systemd puts it in the
 * unit's private $CREDENTIALS_DIRECTORY, root-owned and mode 0440 or 0400, and
 * gives the unit's user read access through an ACL; nobody else can open it.
 * Accepted only for a regular file directly inside this process's
 * CREDENTIALS_DIRECTORY, owned by root, in a root-owned directory that no one
 * else can write, with no write, execute or other bits. Every other path keeps
 * the strict owner-only rule.
 */
export function ownerOnly(path, { env = process.env, rootUid = 0 } = {}) {
  const st = statSync(path)
  const mode = st.mode & 0o777
  if (!(mode & 0o077)) return
  if (systemdCredential(path, st, env.CREDENTIALS_DIRECTORY, rootUid)) return
  throw Error(`not owner-only (mode ${mode.toString(8)}): ${path}`)
}

function systemdCredential(path, st, dir, rootUid) {
  if (!dir || !isAbsolute(dir) || !st.isFile() || st.uid !== rootUid) return false
  if ((st.mode & 0o777 & ~0o440) !== 0) return false
  try {
    const real = realpathSync(dir)
    const d = statSync(real)
    return d.isDirectory() && d.uid === rootUid && (d.mode & 0o022) === 0 && dirname(realpathSync(path)) === real
  } catch { return false }
}

/**
 * Whether a provider failure is transient (retry later) rather than a fault.
 * MeshSDK's parseHttpError references the browser-only XMLHttpRequest when a
 * request gets no HTTP response, so in Node a timeout or reset surfaces as
 * "ReferenceError: XMLHttpRequest is not defined". That, network error codes,
 * 408/425/429 and 5xx are transient; everything else (4xx, bad data) is not.
 * Never shim XMLHttpRequest globally: axios picks its adapter from it.
 */
const TRANSIENT_CODES = /\b(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ESOCKETTIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|ERR_NETWORK|socket hang up)\b/
/** A ReferenceError from any realm (a library may evaluate in its own context). */
const isReferenceError = (e) => e instanceof ReferenceError || (e?.name === "ReferenceError" && typeof e?.message === "string")
export function transientProviderError(e) {
  if (isReferenceError(e) && /\bXMLHttpRequest is not defined\b/.test(e.message)) return true
  const status = Number(e?.status ?? e?.response?.status)
  if ([408, 425, 429].includes(status) || (status >= 500 && status <= 599)) return true
  let parsed = null
  if (typeof e === "string") { try { parsed = JSON.parse(e) } catch { /* not JSON */ } }
  const ps = Number(parsed?.status)
  if ([408, 425, 429].includes(ps) || (ps >= 500 && ps <= 599)) return true
  return TRANSIENT_CODES.test(String(e?.code ?? "") + " " + String(e?.message ?? "") + " " + String(parsed?.code ?? "") + " " + (typeof e === "string" ? e : ""))
}

/**
 * Opens the provider for `network` from `envFile`, whose CARDANO_NETWORK must
 * name the same network. Returns { provider, scrub }. `scrub(text)` removes
 * the key, URL and host from any text before it is shown.
 */
export function openProvider(envFile, network) {
  if (!envFile) throw Error("an explicit --env-file is required")
  identityOf(network)
  ownerOnly(envFile)
  const env = parseEnv(readFileSync(envFile, "utf8"))
  if ((env.CARDANO_NETWORK ?? "").trim() !== network) throw Error("provider env: CARDANO_NETWORK is not " + network)
  const key = (env.DEMETER_API_KEY ?? "").trim()
  if (!/^[A-Za-z0-9_-]{8,}$/.test(key)) throw Error("provider env: DEMETER_API_KEY missing or malformed")
  const url = `https://${key}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`
  const host = new URL(url).host
  const scrub = x => String(x).split(url).join("<provider>").split(host).join("<provider>").split(key).join("<key>")
  const inner = new BlockfrostProvider(url)
  if (inner._axiosInstance?.defaults) inner._axiosInstance.defaults.httpsAgent = KEEP_ALIVE
  // Every call goes through here so that no error can carry the key out.
  const wrap = name => async (...args) => {
    try { return await inner[name](...args) } catch (e) {
      const err = Error(scrub(e?.message ?? (typeof e === "object" ? JSON.stringify(e) : e)))
      if (typeof e?.name === "string") err.name = scrub(e.name)
      if (typeof e?.stack === "string") err.stack = scrub(e.stack)
      if (typeof e?.code === "string") err.code = scrub(e.code)
      err.status = e?.status ?? e?.response?.status
      // Read paths may retry these; a no-response failure gets a clear, key-free message.
      err.transient = transientProviderError(e)
      if (isReferenceError(e) && err.transient) err.message = "provider request got no HTTP response (" + name + ")"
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

/** Identity and parameter checks for `network`; returns the rows and throws if any fails. */
export async function checkIdentity(provider, network) {
  const PINNED = identityOf(network)
  const g = await provider.get("genesis")
  const pinned = await provider.get("blocks/" + PINNED.block.height)
  const pp = await provider.get("epochs/latest/parameters")
  const tip = await provider.get("blocks/latest")
  const rows = [
    ["network magic " + PINNED.magic, Number(g.network_magic) === PINNED.magic],
    ["system start " + PINNED.systemStart, Number(g.system_start) === PINNED.systemStart],
    ["pinned block " + PINNED.block.height, pinned?.hash === PINNED.block.hash],
    ["protocol major " + PINNED.protocolMajor, Number(pp.protocol_major_ver) === PINNED.protocolMajor],
    ["max tx size " + PINNED.maxTxSize, Number(pp.max_tx_size) === PINNED.maxTxSize],
    ["coins per UTxO byte " + PINNED.coinsPerUtxoByte, Number(pp.coins_per_utxo_size) === PINNED.coinsPerUtxoByte],
  ]
  const failed = rows.filter(([, ok]) => !ok).map(([n]) => n)
  if (failed.length) throw Error(network + " identity check failed: " + failed.join(", "))
  return { rows, tip: { slot: Number(tip.slot), height: Number(tip.height), hash: tip.hash, time: Number(tip.time) }, params: pp }
}
