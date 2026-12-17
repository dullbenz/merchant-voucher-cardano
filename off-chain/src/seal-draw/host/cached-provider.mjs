// Read cache for the service's chain provider. Every call it serves is a read
// of public chain data; nothing here builds, signs or submits.
//
// - Data that never changes is kept for the life of the process (bounded,
//   oldest dropped first): genesis, scripts/*, epochs/<n>/parameters.
// - A transaction or block near the tip can still be rolled back, so reads by
//   hash or height are kept for 20 s only; that covers the burst of repeated
//   reads one page load makes without hiding a rollback for long.
// - Live views change with every block (about 20 s): the tip, address UTxO
//   sets and spent status are kept for a few seconds only.
// - Identical reads in flight share one request.
// - Errors and empty answers are never cached, so a missing transaction or a
//   provider outage is asked again on the next call.
//
// The worker does not use this cache: it must see every block as it lands.

const FOREVER = Infinity
const RULES = [
  [/^genesis$/, FOREVER],
  [/^blocks\/(?!latest)[0-9a-f]+$/, 20_000],
  [/^txs\/[0-9a-f]{64}$/, 20_000],
  [/^scripts\//, FOREVER],
  [/^epochs\/[0-9]+\/parameters$/, FOREVER],
  [/^epochs\/latest\/parameters$/, 60_000],
  [/^blocks\/latest$/, 3_000],
  [/^txs\/[0-9a-f]{64}\/utxos$/, 5_000],
  [/^addresses\//, 3_000],
  [/^accounts\//, 30_000],
]
export const LIVE_MS = 3_000
const MAX_ENTRIES = 5_000

export function ttlOf(path) {
  for (const [re, ms] of RULES) if (re.test(path)) return ms
  return 0
}

/**
 * Wraps `provider` (the strict, key-scrubbing provider) with the cache above.
 * `get`, `fetchAddressUTxOs` and `fetchUTxOs` are cached; every other method
 * passes through unchanged.
 */
export function cachedProvider(provider, { now = Date.now, maxEntries = MAX_ENTRIES } = {}) {
  const store = new Map() // key -> { value, until }
  const flight = new Map() // key -> promise

  function remember(key, value, ms) {
    if (!ms || value == null) return
    store.delete(key)
    store.set(key, { value, until: ms === FOREVER ? FOREVER : now() + ms })
    while (store.size > maxEntries) store.delete(store.keys().next().value)
  }

  function cached(key, ms, load) {
    if (ms) {
      const hit = store.get(key)
      if (hit && hit.until > now()) return Promise.resolve(hit.value)
      if (hit) store.delete(key)
    }
    if (flight.has(key)) return flight.get(key)
    const p = (async () => {
      try {
        const value = await load()
        remember(key, value, ms)
        return value
      } finally {
        flight.delete(key)
      }
    })()
    flight.set(key, p)
    return p
  }

  const wrapped = {
    get: (path) => cached("get:" + path, ttlOf(String(path).split("?")[0]), () => provider.get(path)),
    fetchAddressUTxOs: (address, ...rest) =>
      rest.length ? provider.fetchAddressUTxOs(address, ...rest) : cached("addr:" + address, LIVE_MS, () => provider.fetchAddressUTxOs(address)),
    fetchUTxOs: (hash, index) => cached(`utxo:${hash}#${index ?? ""}`, 5_000, () => provider.fetchUTxOs(hash, index)),
    /** Drops every live entry (after a submission), keeping the permanent ones. */
    invalidate() {
      for (const [k, v] of store) if (v.until !== FOREVER) store.delete(k)
    },
  }
  return new Proxy(provider, {
    get(target, name) {
      if (Object.hasOwn(wrapped, name)) return wrapped[name]
      const v = target[name]
      return typeof v === "function" ? v.bind(target) : v
    },
  })
}
