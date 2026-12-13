// Shared by the packaged handler smoke and the independent origin check.
// Production CI requires paused service. An explicit --open check requires
// all participant actions, fresh worker readiness and current admissions.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

const actions = ["create","order","fill","cancel","contribute","claim","refund","close","reclaim","burnLosing"]
const ref = /^[0-9a-f]{64}#(0|[1-9][0-9]*)$/
const sorted = v => Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ?
  Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v

export function verifyRelease(c, pin, args = process.argv.slice(2)) {
  const open = args.includes("--open")
  assert.equal(c.apiVersion,1)
  assert(c.identity.ok && c.identity.magic === 1 && c.identity.systemStart === 1654041600)
  assert.equal(c.identity.pinnedBlock, "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8")
  assert(c.service.fresh && /^[0-9a-f]{64}$/.test(c.tip.hash) && /^\d+$/.test(c.tip.slot))
  assert(Math.abs(Date.now() - Date.parse(c.tip.observedAt)) < 120000)
  assert.equal(c.service.writeMode, open ? "open" : "disabled")
  const d = c.deployment
  assert(/^[a-f0-9]{64}$/.test(pin) && d && c.deploymentId === d.id)
  assert.equal(d.manifestDigest, pin)
  const { id, policy, scriptHex, factoryHex, factoryUnit, scriptRefs, preset } = d
  const manifest = sorted({ id, policy, scriptHex, factoryHex, factoryUnit, scriptRefs, preset })
  assert.equal(createHash("sha256").update(JSON.stringify(manifest)).digest("hex"), pin)
  assert(ref.test(d.settingsRef) && ref.test(d.factoryRef) && scriptRefs.length === 1 && ref.test(scriptRefs[0]))
  assert(Number.isInteger(d.remainingCreates) && d.remainingCreates >= 0 && d.remainingCreates <= 8)
  assert(Array.isArray(d.capabilities))
  assert.deepEqual([...d.capabilities].sort(), open ? [...actions].sort() : [])
  if (open) {
    assert.equal(c.service.workerStatus, "online")
    assert(d.remainingCreates > 0 && Date.parse(d.admissionsEnd) > Date.now())
  }
}

export function verifyDraws(c, page) {
  assert(page.deploymentId === c.deploymentId && Array.isArray(page.items))
  for (const d of page.items) {
    assert(Array.isArray(d.admissibleActions))
    if (c.service.writeMode === "disabled") assert.equal(d.admissibleActions.length, 0)
    else assert(d.admissibleActions.every(a => c.deployment.capabilities.includes(a)))
  }
}
