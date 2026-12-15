// The SealDraw validators a deployment depends on, as built by the pinned
// Aiken 1.1.24 from on-chain/ (unapplied script hashes in blueprint/plutus.json).
// A clean CI build must reproduce them byte for byte before anything is
// tested or shipped: the pilot and V2 deployments on Preprod were applied
// from exactly these scripts.
//
//   node lace-hosting/deploy/blueprint-pins.mjs blueprint/plutus.json
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const VALIDATOR_PINS = Object.freeze({
  "seal_draw.seal_draw": "aa46f5f2265ddecc4c89cadb7659791224a7dace480cd9f9a645b45b",
  "seal_draw_factory.seal_draw_factory": "9de8650aec51f2b70a48a94523f7f10b48bd6dd80e7fdf93eb40aded",
  "seal_draw_v2.seal_draw_v2": "f92b4c914218890464b421d4c753d4567024a059f238e1731154ebc2",
  "seal_draw_factory_v2.seal_draw_factory_v2": "a876b14789987d309fa53c800d68ef577b9e2e9a0c3f2e6183a0e78b",
})

/** Every handler of each pinned validator has exactly the pinned hash. */
export function checkBlueprint(blueprint) {
  const validators = blueprint?.validators
  if (!Array.isArray(validators)) throw Error("not a CIP-57 blueprint")
  for (const [name, hash] of Object.entries(VALIDATOR_PINS)) {
    const handlers = validators.filter((v) => typeof v.title === "string" && v.title.startsWith(name + "."))
    if (handlers.length === 0) throw Error("blueprint has no " + name)
    for (const v of handlers) if (v.hash !== hash) throw Error(`${v.title} hash ${v.hash} differs from the pinned ${hash}`)
  }
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkBlueprint(JSON.parse(readFileSync(process.argv[2], "utf8")))
  console.log("blueprint matches the pinned SealDraw validators")
}
