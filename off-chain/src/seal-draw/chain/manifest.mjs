// Deployment manifest loader. Refuses the template (status "not-deployed"),
// any network but Preprod magic 1, and any record with a missing or
// malformed hash, address or reference. Returns what plans.context() needs.
import { readFileSync } from "node:fs"

const hash = (v, n) => typeof v === "string" && new RegExp(`^[0-9a-f]{${2 * n}}$`).test(v)
const outRef = r => r && hash(r.txHash, 32) && Number.isInteger(r.outputIndex) && r.outputIndex >= 0

// Historical public identities are deny-only. An edited id and schema must never re-enable them.
export function assertFreshFunding(txHash) {
  if (!hash(txHash, 32) || txHash === "bd6edea3069c09ead87742cbf0aa47033cb3a43fae05d65c02d2e82361c35970")
    throw Error("fresh funding transaction required")
}

export function checkManifest(m) {
  const fail = why => { throw Error("SealDraw manifest refused: " + why) }
  if (m?.schema !== "seal-draw/deployment/v1") fail("unknown schema")
  if (m.network !== "preprod" || m.magic !== 1) fail("Preprod magic 1 only")
  if (m.testAdaOnly !== true) fail("test ADA only")
  if (m.status !== "deployed") fail("status is " + JSON.stringify(m.status) + ", not deployed")
  if (!hash(m.factoryHash, 28) || !hash(m.drawPolicy, 28)) fail("factory hash and draw policy required")
  if (!outRef(m.parameters?.bootstrapRef) || !outRef(m.drawReferenceRef) || !hash(m.bootstrapTx, 32)) fail("bootstrap and reference script required")
  if (!hash(m.settings?.policy, 28) || typeof m.settings.name !== "string" || !/^addr_test1w/.test(m.settings.address ?? "")) fail("settings NFT required")
  if (typeof m.id !== "string" || !hash(m.manifestDigest, 32) || typeof m.factoryScriptCbor !== "string") fail("id, digest and factory script required")
  if (!/^addr_test1w/.test(m.factoryAddress ?? "") || !/^addr_test1w/.test(m.drawAddress ?? "")) fail("Preprod script addresses required")
  assertFreshFunding(m.parameters.bootstrapRef.txHash)
  if (m.settings.policy === "80123b9a562b73e8e2fde727620b662f9aa77db77d306f190f4e7a39" ||
      m.factoryHash === "09a9cd0da1771e374b90e42a649ed3cc6bb51a47e7c2300cc978a1aa" ||
      m.drawPolicy === "212dd67b71d986c0e1e009aedb8317040d8b93cf78b69988783e74ae" ||
      m.manifestDigest === "395fa06633172c5860b350668bf0fc6280aa961970e9d5bcf5c0bd4da8425d8a" ||
      m.drawReferenceRef.txHash === "ab0e40e858ea80d233308c63e9b819d1408dfe2f8a0bca3a715fa7cf0ded6a2a")
    fail("retired pilot")
  if (m.id !== "seal-draw-preprod-" + m.factoryHash.slice(0, 16)) fail("deployment id does not match factory")
  return { ...m, network: "preprod", magic: 1 }
}

export const loadManifest = path => checkManifest(JSON.parse(readFileSync(path, "utf8")))
