// Deployment manifest loader. Refuses the template (status "not-deployed"),
// any network but Preprod magic 1, and any record with a missing or
// malformed hash, address or reference. Returns what plans.context() needs.
import { readFileSync } from "node:fs"

const hash = (v, n) => typeof v === "string" && new RegExp(`^[0-9a-f]{${2 * n}}$`).test(v)
const outRef = r => r && hash(r.txHash, 32) && Number.isInteger(r.outputIndex) && r.outputIndex >= 0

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
  if (m.id !== "seal-draw-preprod-" + m.factoryHash.slice(0, 16)) fail("deployment id does not match factory")
  return { ...m, network: "preprod", magic: 1 }
}

export const loadManifest = path => checkManifest(JSON.parse(readFileSync(path, "utf8")))
