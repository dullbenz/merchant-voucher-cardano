// Deployment record loader for a SealDraw V3 release (spec/sealdraw-v3.md).
// Refuses the template (status "not-deployed"), an unknown network or a
// magic that is not its network's, and any record with a missing or
// malformed hash, address, reference or timing. Returns what
// plans.context() needs.
import { readFileSync } from "node:fs"
import { networkOf } from "./abi.mjs"
import { parseAddress, toBech32 } from "./decode.mjs"
import { RELEASE_TITLES } from "./plans.mjs"

export const SCHEMA = "sealdraw/deployment/v3"
const hash = (v, n) => typeof v === "string" && new RegExp(`^[0-9a-f]{${2 * n}}$`).test(v)
const outRef = r => r && hash(r.txHash, 32) && Number.isInteger(r.outputIndex) && r.outputIndex >= 0
const decimal = v => typeof v === "string" && /^[1-9][0-9]{0,15}$/.test(v)
const scriptAddress = (net, h, a) => typeof a === "string" && a === toBech32({ script: h }, net)

// Setup steps in dependency order; confirmations are recorded in this order.
export const SETUP_STEPS = Object.freeze([
  "S1-settings-launch", "S2-factory-bootstrap", "S3-draw-reference", "S4-verifier-reference", "S5-verifier-registration",
])
export const SETUP_DEPTH = 3

export function checkManifest(m) {
  const fail = why => { throw Error("SealDraw manifest refused: " + why) }
  if (m?.schema !== SCHEMA) fail("unknown schema")
  let net
  try { net = networkOf(m.network) } catch { fail("unknown network") }
  if (m.magic !== net.magic) fail("magic does not match " + net.name)
  if (m.status !== "deployed") fail("status is " + JSON.stringify(m.status) + ", not deployed")
  const t = m.release?.blueprintTitles
  if (t?.draw !== RELEASE_TITLES.draw || t.factory !== RELEASE_TITLES.factory || t.verifier !== RELEASE_TITLES.verifier) fail("not a V3 release")
  const tm = m.timing
  if (!decimal(tm?.sealMs) || !decimal(tm.settleMs) || !decimal(tm.rate)) fail("timing required")
  if (BigInt(tm.sealMs) % 1000n || BigInt(tm.settleMs) % 1000n) fail("timing must be whole seconds")
  if (!hash(m.factoryHash, 28) || !hash(m.drawPolicy, 28) || !hash(m.verifierHash, 28)) fail("factory, draw and verifier hashes required")
  if (!outRef(m.parameters?.bootstrapRef) || !outRef(m.drawReferenceRef) || !outRef(m.verifierReferenceRef) || !hash(m.bootstrapTx, 32)) fail("bootstrap and reference scripts required")
  if (!hash(m.settings?.policy, 28) || typeof m.settings.name !== "string" || !/^([0-9a-f]{2}){1,32}$/.test(m.settings.name) || !m.settings.address?.startsWith(net.addressPrefix)) fail("settings NFT required")
  if (!hash(m.manifestDigest, 32)) fail("digest required")
  if (!scriptAddress(net, m.factoryHash, m.factoryAddress) || !scriptAddress(net, m.drawPolicy, m.drawAddress)) fail("script addresses must be canonical on " + net.name)
  if (m.id !== `sealdraw-${net.name}-${m.factoryHash.slice(0, 16)}`) fail("deployment id does not match network and factory")
  return { ...m, network: net.name, magic: net.magic }
}

export const loadManifest = path => checkManifest(JSON.parse(readFileSync(path, "utf8")))

/** Payment key hash of a canonical key address on `net`, or throws. Script and unsupported addresses are refused. */
export function keyOf(address, what, net) {
  let a
  try { a = parseAddress(address) } catch { a = null }
  if (!a?.key || a.unsupported || !address?.startsWith(net.addressPrefix) || toBech32(a, net) !== address) throw Error(`SealDraw manifest refused: ${what} must be a canonical ${net.name} key address`)
  return a.key
}

/**
 * Operator record of a deployed release: who funded setup, where the
 * reference scripts live, and the exact depth >= 3 readback of every setup
 * step. These fields are private: the public manifest (the pinned digest)
 * does not use them.
 */
export function checkOperatorRecord(m) {
  checkManifest(m)
  const net = networkOf(m.network)
  const fail = why => { throw Error("SealDraw manifest refused: " + why) }
  const boot = keyOf(m.bootstrapAddress, "bootstrapAddress", net)
  const carrier = keyOf(m.referenceAddress, "referenceAddress", net)
  if (boot === carrier) fail("the reference scripts must be held by a key other than the bootstrap key")
  const c = m.confirmations
  const n = SETUP_STEPS.length
  if (!Array.isArray(c) || c.length !== n) fail(`${n} setup confirmations required`)
  c.forEach((r, i) => {
    if (r?.step !== SETUP_STEPS[i]) fail(`confirmation ${i} must be ${SETUP_STEPS[i]}`)
    if (!hash(r.txHash, 32) || !hash(r.block, 32)) fail(`${r.step}: transaction and block hashes required`)
    if (!Number.isSafeInteger(r.height) || r.height <= 0 || !/^[0-9]+$/.test(String(r.slot))) fail(`${r.step}: height and slot required`)
    if (!Number.isSafeInteger(r.depthAtVerify) || r.depthAtVerify < SETUP_DEPTH) fail(`${r.step}: depth >= ${SETUP_DEPTH} required`)
    if (r.existing !== undefined && (r.existing !== true || i !== n - 1)) fail(`${r.step}: only the verifier registration may be an existing one`)
    // An existing registration (host/verify.mjs existingRegistration) predates this release's setup.
    if (r.existing) { if (BigInt(r.slot) >= BigInt(c[0].slot)) fail(`${r.step}: an existing registration must predate S1`) }
    else if (i && (r.height < c[i - 1].height || BigInt(r.slot) <= BigInt(c[i - 1].slot))) fail(`${r.step} precedes the step it depends on`)
  })
  if (new Set(c.map(r => r.txHash)).size !== n) fail("setup transactions must be distinct")
  if (c[1].txHash !== m.bootstrapTx || c[2].txHash !== m.drawReferenceRef.txHash || c[3].txHash !== m.verifierReferenceRef.txHash)
    fail("setup record does not match the factory and reference scripts")
  return m
}
