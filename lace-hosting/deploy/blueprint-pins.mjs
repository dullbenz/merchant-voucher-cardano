// The SealDraw V3 validators a deployment depends on, as built by the pinned
// Aiken 1.1.24 from on-chain/ (unapplied script hashes in blueprint/plutus.json).
// A clean CI build must reproduce them byte for byte before anything is
// tested or shipped: every V3 deployment, on either network, is applied from
// exactly these scripts. A contract change updates these pins in the same commit.
//
//   node lace-hosting/deploy/blueprint-pins.mjs blueprint/plutus.json
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const VALIDATOR_PINS = Object.freeze({
  "seal_draw.seal_draw": "3de976f25a4582729f8347c6a7711281ae7f75fe4a1b7a768107045c",
  "seal_draw_factory.seal_draw_factory": "48f8806ae384f064a3e853dc659276d543598ebf709b87bcaed87c55",
  "seal_draw_verifier.seal_draw_verifier": "5894bbea4dcc31857702bafdec409a70be4fd4505cb97e981be318ae",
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
