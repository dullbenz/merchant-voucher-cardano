// Guards for local-only SealDraw harnesses (TEST-ADA on an isolated Yaci
// devnet). Every endpoint must be loopback, the chain must report magic 42,
// and no request may leave for another origin or follow a redirect. Nothing
// here reads keys or a .env file; callers pass the three URLs explicitly.

export const LOCAL_MAGIC = 42
// Public networks this harness must never talk to: Mainnet, Preprod, Preview.
export const PUBLIC_MAGICS = Object.freeze([764824073, 1, 2])
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

function local(raw, protocol, path, what) {
  let u
  try { u = new URL(raw) } catch { throw Error(what + " must be a local URL") }
  if (u.protocol !== protocol || !LOOPBACK.has(u.hostname) || !/^[0-9]{1,5}$/.test(u.port) ||
      Number(u.port) < 1 || Number(u.port) > 65535 || u.username || u.password || u.search || u.hash ||
      u.pathname !== path)
    throw Error(what + " must be " + protocol + "//localhost:<port>" + (path === "/" ? "" : path))
  return u
}

/** The three local endpoints, or throws. Only loopback hosts with explicit ports are accepted. */
export function localEndpoints(env) {
  const indexer = local(env.INDEXER_URL ?? "", "http:", "/api/v1/", "INDEXER_URL")
  const admin = local(env.YACI_ADMIN_URL ?? "", "http:", "/", "YACI_ADMIN_URL")
  const ogmios = local(env.OGMIOS_URL ?? "", "ws:", "/", "OGMIOS_URL")
  const ports = new Set([indexer.port, admin.port, ogmios.port])
  if (ports.size !== 3) throw Error("the indexer, admin and Ogmios ports must differ")
  return {
    indexer: indexer.href,
    admin: admin.origin,
    ogmios: "ws://" + ogmios.host,
    origins: new Set([indexer.origin, admin.origin]),
  }
}

/** A fetch that refuses every origin but the local ones and never follows a redirect. */
export function localOnlyFetch(fetchImpl, origins) {
  return (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
    if (!origins.has(url.origin)) return Promise.reject(Error("non-local request refused"))
    return fetchImpl(input, { ...init, redirect: "error" })
  }
}

/**
 * The chain must be an isolated testnet with magic 42 on protocol version 11
 * with 16,384-byte transactions, and its tip time must agree with genesis.
 * Returns the genesis start in ms.
 */
export function checkLocalChain({ genesis, block, params }) {
  const magic = Number(genesis?.networkMagic)
  if (PUBLIC_MAGICS.includes(magic)) throw Error("refusing a public network (magic " + magic + ")")
  if (magic !== LOCAL_MAGIC || genesis.network !== "testnet") throw Error("not the isolated magic-42 devnet")
  const start = Date.parse(genesis.startTime)
  if (!Number.isFinite(start) || Number(block?.time) * 1000 - Number(block?.slot) * 1000 !== start)
    throw Error("tip time does not match genesis")
  if (params?.version?.major !== 11 || params?.maxTransactionSize?.bytes !== 16384)
    throw Error("unexpected protocol parameters")
  return start
}

/** Ceilings every measured transaction must meet (worker.mjs GUARD for checkpoints, the project ceiling otherwise). */
export function budgetBreaches(row, guard) {
  const out = []
  if (row.mem > row.declaredMem) out.push("memory above declared")
  if (row.cpu > row.declaredCpu) out.push("cpu above declared")
  if (row.bytes > 16384) out.push("size above the ledger limit")
  if (row.fee > 2_000_000) out.push("fee above 2 tADA")
  if (row.declaredMem > 4_950_000) out.push("declared memory above the project ceiling")
  if (row.declaredCpu > 3_000_000_000) out.push("declared cpu above the project ceiling")
  if (row.phase && (row.bytes > guard.bytes || row.mem > guard.mem || row.cpu > guard.cpu)) out.push("checkpoint above the worker guard")
  return out
}

/** Per-action maxima of measured rows, for the evidence summary. */
export function budgetSummary(rows) {
  const by = {}
  for (const r of rows) {
    const b = (by[r.action] ??= { count: 0, maxMem: 0, maxCpu: 0, maxBytes: 0, maxFee: 0 })
    b.count++
    b.maxMem = Math.max(b.maxMem, r.mem)
    b.maxCpu = Math.max(b.maxCpu, r.cpu)
    b.maxBytes = Math.max(b.maxBytes, r.bytes)
    b.maxFee = Math.max(b.maxFee, r.fee)
  }
  return by
}
