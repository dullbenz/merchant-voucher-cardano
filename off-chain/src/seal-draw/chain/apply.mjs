// Applies the SealDraw script family with the pinned Aiken CLI (MeshJS
// 2.0.1 cannot decode these scripts; spec/settle.md 12.6). Order, so that no
// hash depends on itself:
//   1. seal_draw_factory(bootstrap out-ref)       -> factory hash F
//   2. seal_draw(Config{F, settings policy, settings name, magic 1}) -> draw policy P
//   3. bootstrap transaction mints the factory token with state {P, preset 1,
//      remaining 8, admissions_end = lower bound + 7 days}.
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { serializeData, serializePlutusScript, applyCborEncoding, deserializeAddress } from "@meshsdk/core"
import { outRef, configData, NETWORK } from "./abi.mjs"

function applyParam(blueprint, module, validator, cbor) {
  const dir = mkdtempSync(resolve(tmpdir(), "seal-draw-"))
  try {
    writeFileSync(resolve(dir, "in.json"), JSON.stringify(blueprint))
    const run = spawnSync("aiken", ["blueprint", "apply", "-i", "in.json", "-o", "out.json", "-m", module, "-v", validator, cbor], { cwd: dir, encoding: "utf8" })
    if (run.status !== 0) throw Error("aiken blueprint apply failed: " + (run.stderr || run.error?.message || "").slice(-400))
    return JSON.parse(readFileSync(resolve(dir, "out.json")))
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const pick = (bp, title) => {
  const v = bp.validators.find(x => x.title === title)
  if (!v) throw Error("blueprint lacks " + title)
  return v
}

/**
 * Blueprint compiledCode -> the script form Mesh hashes (one more CBOR
 * wrapping) and its Preprod address (network id 0, no stake credential).
 * Fails if Mesh's hash differs from the blueprint's.
 */
export function meshScript(compiledCode, hash) {
  const code = applyCborEncoding(compiledCode)
  const address = serializePlutusScript({ code, version: "V3" }, undefined, 0).address
  if (deserializeAddress(address).scriptHash !== hash) throw Error("script hash mismatch for " + hash)
  return { code, address }
}

/**
 * The applied family for one release. Fails closed on any network other than
 * Preprod (magic 1).
 */
export function applyFamily(blueprint, { bootstrapRef, settingsPolicy, settingsName, magic }) {
  if (magic !== NETWORK.magic) throw Error("SealDraw is Preprod-only: magic must be 1")
  let bp = applyParam(blueprint, "seal_draw_factory", "seal_draw_factory", serializeData(outRef(bootstrapRef)))
  const factory = pick(bp, "seal_draw_factory.seal_draw_factory.mint")
  bp = applyParam(bp, "seal_draw", "seal_draw", serializeData(configData({ factory: factory.hash, settingsPolicy, settingsName, magic })))
  const draw = pick(bp, "seal_draw.seal_draw.mint")
  return {
    factory: { hash: factory.hash, ...meshScript(factory.compiledCode, factory.hash), bytes: factory.compiledCode.length / 2 },
    draw: { policy: draw.hash, ...meshScript(draw.compiledCode, draw.hash), bytes: draw.compiledCode.length / 2 },
  }
}

/**
 * The applied V2 family (spec/seal-draw-v2.md): seal_draw_factory_v2(bootstrap
 * out-ref) -> F2, then seal_draw_v2(Config{F2, V2 Settings, magic 1}) -> P2.
 * Its bootstrap mints the factory token with FactoryV2 {P2, preset 2}. Never
 * touches the pilot validators.
 */
export function applyFamilyV2(blueprint, { bootstrapRef, settingsPolicy, settingsName, magic }) {
  if (magic !== NETWORK.magic) throw Error("SealDraw is Preprod-only: magic must be 1")
  let bp = applyParam(blueprint, "seal_draw_factory_v2", "seal_draw_factory_v2", serializeData(outRef(bootstrapRef)))
  const factory = pick(bp, "seal_draw_factory_v2.seal_draw_factory_v2.mint")
  bp = applyParam(bp, "seal_draw_v2", "seal_draw_v2", serializeData(configData({ factory: factory.hash, settingsPolicy, settingsName, magic })))
  const draw = pick(bp, "seal_draw_v2.seal_draw_v2.mint")
  return {
    factory: { hash: factory.hash, ...meshScript(factory.compiledCode, factory.hash), bytes: factory.compiledCode.length / 2 },
    draw: { policy: draw.hash, ...meshScript(draw.compiledCode, draw.hash), bytes: draw.compiledCode.length / 2 },
  }
}
