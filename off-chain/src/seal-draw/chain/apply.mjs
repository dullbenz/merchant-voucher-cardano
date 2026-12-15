// Applies the SealDraw V3 script family with the pinned Aiken CLI (MeshJS
// 2.0.1 cannot decode these scripts). Order, so that no hash depends on
// itself (spec/sealdraw-v3.md, section 2):
//   1. seal_draw_verifier (no parameters)         -> verifier hash V
//   2. seal_draw_factory(bootstrap out-ref)       -> factory hash F
//   3. seal_draw(Config{F, Settings NFT, magic, timing, V}) -> draw policy P
//   4. the bootstrap transaction mints the factory token with Factory{P, 3}.
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { serializeData, serializePlutusScript, serializeRewardAddress, applyCborEncoding, deserializeAddress } from "@meshsdk/core"
import { outRef, configData, networkOf, timingOf } from "./abi.mjs"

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
 * wrapping) and its address on `networkId` (no stake credential). Fails if
 * Mesh's hash differs from the blueprint's.
 */
export function meshScript(compiledCode, hash, networkId) {
  const code = applyCborEncoding(compiledCode)
  const address = serializePlutusScript({ code, version: "V3" }, undefined, networkId).address
  if (deserializeAddress(address).scriptHash !== hash) throw Error("script hash mismatch for " + hash)
  return { code, address }
}

/**
 * The applied V3 family for one release on `network` ("mainnet" or
 * "preprod") with the release `timing` {sealMs, settleMs, iterations}.
 */
export function applyFamily(blueprint, { bootstrapRef, settingsPolicy, settingsName, network, timing }) {
  const net = networkOf(network)
  const t = timingOf(timing)
  const verifier = pick(blueprint, "seal_draw_verifier.seal_draw_verifier.withdraw")
  let bp = applyParam(blueprint, "seal_draw_factory", "seal_draw_factory", serializeData(outRef(bootstrapRef)))
  const factory = pick(bp, "seal_draw_factory.seal_draw_factory.mint")
  const config = { factory: factory.hash, settingsPolicy, settingsName, magic: net.magic, timing: t, verifier: verifier.hash }
  bp = applyParam(bp, "seal_draw", "seal_draw", serializeData(configData(config)))
  const draw = pick(bp, "seal_draw.seal_draw.mint")
  const script = v => ({ ...meshScript(v.compiledCode, v.hash, net.id), bytes: v.compiledCode.length / 2 })
  return {
    network: net.name, timing: t,
    // The verifier runs as a withdrawal: its reward address must be registered once.
    verifier: { hash: verifier.hash, ...script(verifier), reward: serializeRewardAddress(verifier.hash, true, net.id) },
    factory: { hash: factory.hash, ...script(factory) },
    draw: { policy: draw.hash, ...script(draw) },
  }
}
