// One service over several pinned SealDraw releases (TEST-ADA, Preprod only).
// Each release keeps its own reader and builder (chain-reader.mjs,
// tx-builder.mjs), built from its own manifest; these routers pick one by the
// deployment ID a request names and never fall back to another release. The
// service (service/app.ts) independently pins every manifest digest and
// refuses mixed-release transactions; this layer only refuses to compose
// releases that could be confused (same ID, draw policy or factory).

function distinct(readers) {
  const seen = new Set()
  for (const r of readers) {
    const m = r.manifest
    for (const k of [`id:${m.id}`, `policy:${m.drawPolicy}`, `factory:${m.factoryHash}`, `digest:${m.manifestDigest}`]) {
      if (seen.has(k)) throw Error("two releases share " + k.split(":")[0])
      seen.add(k)
    }
  }
}

/**
 * ChainReader over the current release and older pinned ones. `current` may be
 * null: a release whose pin or manifest failed is not composed at all, and the
 * older releases keep serving. Chain-wide reads (identity, refs, transaction
 * status) depend only on the provider, not on a manifest, so they go to the
 * first connected reader; draw reads go only to the release the request names.
 * One older release failing to read does not hide the others.
 */
export function createReleaseReader({ current = null, legacy = [] }) {
  const all = [current, ...legacy].filter(r => r !== null)
  if (all.length === 0) throw Error("no release reader")
  distinct(all)
  const chain = all[0]
  const byId = new Map(all.map(r => [r.manifest.id, r]))
  const empty = { orders: [], receipts: [], creatorDraws: [], past: [], nextCursor: null }
  return {
    identity: () => chain.identity(),
    deployment: () => (current ? current.deployment() : Promise.resolve(null)),
    async legacyDeployments() {
      const deps = await Promise.allSettled(legacy.map(r => r.deployment()))
      return deps.filter(d => d.status === "fulfilled" && d.value !== null).map(d => d.value)
    },
    resolveRefs: refs => chain.resolveRefs(refs),
    listDraws: q => {
      const r = byId.get(q.deploymentId)
      return r ? r.listDraws(q) : Promise.resolve({ items: [], nextCursor: null })
    },
    getDraw: (deploymentId, drawId) => {
      const r = byId.get(deploymentId)
      return r ? r.getDraw(deploymentId, drawId) : Promise.resolve(null)
    },
    positions: q => {
      const r = q.deploymentId === null ? current : byId.get(q.deploymentId)
      return r ? r.positions(q) : Promise.resolve(empty)
    },
    txStatus: (hash, ctx) => chain.txStatus(hash, ctx),
    /** The per-release reader for the worker; null for an unknown ID. */
    release: id => byId.get(id) ?? null,
  }
}

/**
 * TxBuilder over per-release builders, keyed by their manifest ID. A build
 * goes only to the builder whose manifest the request names (that builder
 * re-checks the ID and digest itself). Assembly does not depend on the
 * release: it checks the stored body, its signatures and its live inputs.
 */
export function createReleaseBuilder(entries) {
  const byId = new Map()
  for (const { manifest, builder } of entries) {
    if (byId.has(manifest.id)) throw Error("two builders for one release")
    byId.set(manifest.id, builder)
  }
  const first = entries[0]?.builder
  if (!first) throw Error("no release builder")
  return {
    build(req) {
      const b = byId.get(req.deploymentId)
      if (!b) throw Object.assign(Error("no builder for this release"), { code: "release_digest_changed" })
      return b.build(req)
    },
    assemble: req => first.assemble(req),
  }
}
