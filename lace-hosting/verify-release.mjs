// Shared by the packaged handler smoke and the independent origin check.
// Production CI requires a paused service. An explicit --open check requires
// every participant action and a fresh, online worker.
//
// CI runs these with plain Node (no TypeScript loader), so the network
// identities and the action list are copied here; routes.test.mjs checks them
// against off-chain/src/seal-draw/service/{identity,schema}.ts.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { verifyLegacy } from "../seal-draw-web/scripts/release-pins.mjs"

/** service/identity.ts IDENTITIES: magic, system start (POSIX s), pinned block. */
export const IDENTITIES = Object.freeze({
  preprod: { magic: 1, systemStart: 1654041600, pinnedBlock: "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8" },
  mainnet: { magic: 764824073, systemStart: 1506203091, pinnedBlock: "cf49f4799f903556912b567b15f9b848df80be1ddaeb0313302c3306cc55646e" },
})
/** service/schema.ts USER_ACTIONS. */
export const ACTIONS = Object.freeze(["create", "order", "fill", "cancel", "contribute", "claim", "refund", "close", "reclaim", "burnLosing"])

/** The network a check expects: SEALDRAW_NETWORK, default preprod. */
export function expectedNetwork(value = process.env.SEALDRAW_NETWORK) {
  const n = String(value ?? "").trim() || "preprod"
  assert(Object.hasOwn(IDENTITIES, n), "SEALDRAW_NETWORK must be mainnet or preprod")
  return n
}

/** /context identity is the pinned identity of `network`. */
export function verifyIdentity(c, network = expectedNetwork()) {
  const p = IDENTITIES[network]
  assert(c.apiVersion === 1 && c.identity?.ok === true)
  assert.equal(c.identity.network, network)
  assert(c.identity.magic === p.magic && c.identity.systemStart === p.systemStart)
  assert.equal(c.identity.pinnedBlock, p.pinnedBlock)
}

const ref = /^[0-9a-f]{64}#(0|[1-9][0-9]*)$/
const sorted = v => Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ?
  Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v
/** service/manifest.ts manifestOf: the fields the pin is the SHA-256 of. */
export function manifestDigest(d) {
  const { id, network, policy, scriptHex, factoryHex, factoryUnit, verifierHash, scriptRefs, preset } = d
  return createHash("sha256").update(JSON.stringify(sorted({ id, network, policy, scriptHex, factoryHex, factoryUnit, verifierHash, scriptRefs, preset }))).digest("hex")
}

// `legacy`: pins of older releases that must still be served with every exit (none under V3).
export function verifyRelease(c, pin, args = process.argv.slice(2), legacy = [], network = expectedNetwork()) {
  const open = args.includes("--open")
  verifyIdentity(c, network)
  assert(c.service.fresh && /^[0-9a-f]{64}$/.test(c.tip.hash) && /^\d+$/.test(c.tip.slot))
  assert(Math.abs(Date.now() - Date.parse(c.tip.observedAt)) < 120000)
  assert.equal(c.service.writeMode, open ? "open" : "disabled")
  const d = c.deployment
  assert(/^[a-f0-9]{64}$/.test(pin) && d && c.deploymentId === d.id)
  assert.equal(d.network, network)
  assert.equal(d.manifestDigest, pin)
  assert.equal(manifestDigest(d), pin)
  // V3: the draw script and the verifier script, both as reference scripts.
  assert(Array.isArray(d.scriptRefs) && d.scriptRefs.length === 2 && d.scriptRefs.every(r => ref.test(r)) && d.scriptRefs[0] !== d.scriptRefs[1])
  assert(ref.test(d.factoryRef) && (d.settingsRef === undefined || ref.test(d.settingsRef)))
  assert(Array.isArray(d.capabilities))
  assert.deepEqual([...d.capabilities].sort(), open ? [...ACTIONS].sort() : [])
  if (open) assert.equal(c.service.workerStatus, "online")
  verifyLegacy(c, legacy)
}

export function verifyDraws(c, page) {
  assert(page.deploymentId === c.deploymentId && Array.isArray(page.items))
  for (const d of page.items) {
    assert(Array.isArray(d.admissibleActions))
    if (c.service.writeMode === "disabled") assert.equal(d.admissibleActions.length, 0)
    else assert(d.admissibleActions.every(a => c.deployment.capabilities.includes(a)))
  }
}
