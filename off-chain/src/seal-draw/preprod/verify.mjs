// Read-only chain confirmation for the SealDraw setup transactions, and
// the only path to a final manifest. Never signs or submits.
//
//   node src/seal-draw/preprod/verify.mjs --env-file <provider.env> --keys <dir> --carrier-address <addr> --dir <setup dir>
//        [--step S1|S2|S3|all] [--write-manifest <path>]
//
// Per step it re-reads the artifact BYTES (body hash, fee, inputs, outputs),
// then the chain: confirmed means depth >= 3, valid contract, exact fee and
// inputs, and every output equal to the body. Not seen, included, unknown,
// expired, conflict, failed and mismatch are never confirmation.
// Exit: 0 all requested confirmed; 3 pending (not_seen / included / unavailable); 1 otherwise.
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import { openProvider, checkIdentity, ownerOnly } from "./connect.mjs"
import { checkArtifact, classifyChain, STEPS } from "./checks.mjs"
import { serializeData } from "@meshsdk/core"
import { checkOperatorRecord } from "../chain/manifest.mjs"
import { manifestDigest } from "./setup.mjs"
import { FACTORY_TOKEN_HEX } from "../chain/abi.mjs"
import { factoryStateV2 } from "../chain/abi-v2.mjs"
import { applyFamily, applyFamilyV2 } from "../chain/apply.mjs"
import { releaseOf } from "../chain/plans.mjs"
import { pin } from "../adapters/wire.mjs"

/**
 * Independent rebuild of the record's chain identity from the blueprint and
 * the confirmed bootstrap and Settings: the family is applied again for the
 * release the draft names, and every hash, address, script and the S2 factory
 * datum must match. Nothing in the draft is trusted for these values.
 */
export function rederive(draft, s2Expect, blueprint) {
  const release = releaseOf(draft)
  const fam = (release === 2 ? applyFamilyV2 : applyFamily)(blueprint, { bootstrapRef: draft.parameters.bootstrapRef, settingsPolicy: draft.settings.policy, settingsName: draft.settings.name, magic: 1 })
  if (fam.factory.hash !== draft.factoryHash || fam.factory.code !== draft.factoryScriptCbor || fam.factory.address !== draft.factoryAddress) throw Error("factory does not re-derive from the blueprint")
  if (fam.draw.policy !== draft.drawPolicy || fam.draw.address !== draft.drawAddress) throw Error("draw policy does not re-derive from the blueprint")
  if (release === 2 && s2Expect.datumHex !== serializeData(factoryStateV2({ drawPolicy: fam.draw.policy }))) throw Error("S2 factory datum is not FactoryV2 for this draw policy")
  if (pin(draft) !== draft.manifestDigest) throw Error("public manifest does not pin to the draft digest")
  return release
}

export const stepName = s => s === "all" ? null : STEPS.find(x => x.startsWith(s + "-") || x === s) ?? (() => { throw Error("unknown step " + s) })()

/** provider.get that maps "not found" to null and any other failure to a thrown error. */
export async function getOrNull(provider, path) {
  try { return await provider.get(path) } catch (e) {
    if (e?.status === 404 || /\b404\b|not\s*found/i.test(e?.message ?? "")) return null
    throw e
  }
}

export function loadArtifact(dir, step) {
  const p = resolve(dir, step + ".unsigned.json")
  if (!existsSync(p)) throw Error("missing artifact " + p)
  return JSON.parse(readFileSync(p, "utf8"))
}

/** Reads one step back from the chain. */
export async function verifyStep(provider, tip, a, ctx) {
  const { body, problems } = checkArtifact(a, ctx)
  if (problems.length) return { step: a.step, txHash: a.txHash, status: "bad_artifact", reason: problems.join("; ") }
  let tx, utxos, spentElsewhere = false
  try {
    tx = await getOrNull(provider, "txs/" + body.txHash)
    utxos = tx ? await provider.get(`txs/${body.txHash}/utxos`) : null
    if (!tx) for (const r of [...body.inputs, ...body.collateral]) {
      const [h, ix] = r.split("#")
      const src = await getOrNull(provider, `txs/${h}/utxos`)
      const o = src?.outputs?.find(x => x.output_index === Number(ix))
      if (o?.consumed_by_tx && o.consumed_by_tx !== body.txHash && body.inputs.includes(r)) spentElsewhere = true
    }
  } catch (e) { return { step: a.step, txHash: body.txHash, status: "unavailable", reason: "provider read failed: " + e.message } }
  return { step: a.step, txHash: body.txHash, fee: body.fee, ...classifyChain(body, { tx, utxos, tip, inputsSpentElsewhere: spentElsewhere }) }
}

/** Final manifest from the draft, only when every step is confirmed and the live outputs are unspent. */
export function finalManifest(draft, results, artifacts, { bootstrapAddress, carrierAddress, blueprint } = {}) {
  const by = Object.fromEntries(results.map(r => [r.step, r]))
  for (const s of STEPS) if (by[s]?.status !== "confirmed") throw Error(`${s} is ${by[s]?.status ?? "unchecked"}, not confirmed`)
  const [s1, s2, s3] = STEPS.map(s => artifacts[s])
  const at = (a, r) => Number(Object.keys(a.expect).find(k => k === r)?.split("#")[1])
  const settingsRef = Object.keys(s1.expect)[0], factoryRef = Object.keys(s2.expect)[0], carrierRef = Object.keys(s3.expect)[0]
  if (draft.bootstrapTx !== s2.txHash) throw Error("draft bootstrapTx is not S2")
  if (!bootstrapAddress || draft.bootstrapAddress !== bootstrapAddress) throw Error("draft bootstrap address is not the keys' bootstrap address")
  if (!carrierAddress || draft.drawReferenceAddress !== carrierAddress || s3.expect[carrierRef].address !== carrierAddress) throw Error("draft carrier address is not the verification target")
  if (`${draft.drawReferenceRef.txHash}#${draft.drawReferenceRef.outputIndex}` !== carrierRef) throw Error("draft carrier is not S3's output")
  if (draft.v1.scriptRefs.length !== 1 || draft.v1.scriptRefs[0] !== carrierRef) throw Error("draft v1 scriptRefs is not S3's output")
  if (draft.settings.policy + draft.settings.name !== s1.expect[settingsRef].unit) throw Error("draft Settings is not S1's")
  if (draft.factoryHash + FACTORY_TOKEN_HEX !== s2.expect[factoryRef].unit) throw Error("draft factory is not S2's")
  if (manifestDigest(draft.v1) !== draft.manifestDigest) throw Error("draft digest does not match its v1 manifest")
  if (blueprint) rederive(draft, s2.expect[factoryRef], blueprint)
  else if (releaseOf(draft) === 2) throw Error("a V2 record is written only after an independent rebuild from the blueprint")
  for (const [step, r] of [[STEPS[0], settingsRef], [STEPS[1], factoryRef], [STEPS[2], carrierRef]]) {
    const ix = at(artifacts[step], r)
    if (by[step].spent?.[ix]) throw Error(`${r} is already spent by ${by[step].spent[ix]}`)
  }
  const m = {
    ...draft, status: "deployed",
    note: "Preprod TEST-ADA pilot. Every chain field was read back from Preprod at depth >= 3 with exact outputs by verify.mjs.",
    confirmations: STEPS.map(s => ({ step: s, txHash: by[s].txHash, block: by[s].block, height: by[s].height, slot: by[s].slot, depthAtVerify: by[s].depth })),
  }
  checkOperatorRecord(m)
  return m
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  const dir = arg("--dir"), keysDir = arg("--keys"), carrierAddress = arg("--carrier-address"), only = stepName(arg("--step") ?? "all")
  if (!dir || !keysDir || !carrierAddress) throw Error("--dir, --keys and --carrier-address are required")
  ownerOnly(keysDir)
  const addrs = JSON.parse(readFileSync(resolve(keysDir, "addresses.json"), "utf8"))
  const { provider, scrub } = openProvider(arg("--env-file"))
  let code = 0
  try {
    const id = await checkIdentity(provider)
    const steps = only ? [only] : STEPS
    const artifacts = Object.fromEntries(steps.map(s => [s, loadArtifact(dir, s)]))
    const results = []
    for (const s of steps) results.push(await verifyStep(provider, id.tip, artifacts[s], { bootstrapAddress: addrs.bootstrap, carrierAddress }))
    const pending = new Set(["not_seen", "included", "unavailable"])
    code = results.every(r => r.status === "confirmed") ? 0 : results.every(r => r.status === "confirmed" || pending.has(r.status)) ? 3 : 1
    const out = { identity: id.rows.map(([n, ok]) => `${ok ? "PASS" : "FAIL"} ${n}`), tip: id.tip, results }
    const mpath = arg("--write-manifest")
    if (mpath) {
      if (only || code !== 0) out.manifest = "not written: requires --step all and every step confirmed"
      else {
        if (existsSync(mpath)) throw Error("refusing to overwrite " + mpath)
        const blueprint = JSON.parse(readFileSync(new URL("../../../../blueprint/plutus.json", import.meta.url), "utf8"))
        const m = finalManifest(JSON.parse(readFileSync(resolve(dir, "manifest.draft.json"), "utf8")), results, artifacts, { bootstrapAddress: addrs.bootstrap, carrierAddress, blueprint })
        writeFileSync(mpath, JSON.stringify(m, null, 1) + "\n", { flag: "wx" })
        out.manifest = { path: mpath, id: m.id, manifestDigest: m.manifestDigest }
      }
    }
    console.log(JSON.stringify(out, null, 1))
  } catch (e) { console.error("ERROR " + scrub(e?.message ?? e)); code = 1 }
  process.exit(code)
}
