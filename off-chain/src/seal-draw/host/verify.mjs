// Read-only chain confirmation for the SealDraw V3 setup transactions, and
// the only path to a deployment record. Never signs or submits.
//
//   node --import tsx src/seal-draw/host/verify.mjs --network <mainnet|preprod> --env-file <provider.env>
//        --keys <dir> --dir <setup dir>
//        [--step S1|S2|S3|S4|S5|all] [--write-manifest <new path>]
//
// Per step it re-reads the artifact BYTES (body hash, fee, inputs, outputs,
// certificate), then the chain: confirmed means depth >= 3, valid contract,
// exact fee and inputs, and every output equal to the body; for S5 also the
// registration of exactly the verifier's credential. Not seen, included,
// unknown, conflict, failed and mismatch are never confirmation.
// Exit: 0 all requested confirmed; 3 pending (not_seen / included / unavailable); 1 otherwise.
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import { serializeData } from "@meshsdk/core"
import { openProvider, checkIdentity, ownerOnly } from "./connect.mjs"
import { checkArtifact, classifyChain, CONFIRM_DEPTH, STEPS } from "./checks.mjs"
import { readAddresses } from "./setup.mjs"
import { checkOperatorRecord } from "../chain/manifest.mjs"
import { factoryData, networkOf, FACTORY_TOKEN_HEX } from "../chain/abi.mjs"
import { applyFamily } from "../chain/apply.mjs"
import { pin } from "../adapters/wire.mjs"

const refOf = r => `${r.txHash}#${r.outputIndex}`

/**
 * Independent rebuild of the record's chain identity from the blueprint: the
 * family is applied again from the draft's bootstrap out-ref, Settings,
 * network and timing, and every hash, address, the S2 factory datum and the
 * S5 registration must match. Nothing in the draft is trusted for these values.
 */
export function rederive(draft, artifacts, blueprint) {
  const fam = applyFamily(blueprint, { bootstrapRef: draft.parameters.bootstrapRef, settingsPolicy: draft.settings.policy, settingsName: draft.settings.name, network: draft.network, timing: draft.timing })
  if (fam.factory.hash !== draft.factoryHash || fam.factory.address !== draft.factoryAddress) throw Error("factory does not re-derive from the blueprint")
  if (fam.draw.policy !== draft.drawPolicy || fam.draw.address !== draft.drawAddress) throw Error("draw policy does not re-derive from the blueprint")
  if (fam.verifier.hash !== draft.verifierHash) throw Error("verifier does not re-derive from the blueprint")
  const [, s2, s3, s4, s5] = STEPS.map(s => artifacts[s])
  if (Object.values(s2.expect)[0].datumHex !== serializeData(factoryData({ drawPolicy: fam.draw.policy }))) throw Error("S2 factory datum is not Factory{draw policy, preset}")
  if (Object.values(s3.expect)[0].referenceScriptHash !== fam.draw.policy) throw Error("S3 does not carry the draw script")
  if (Object.values(s4.expect)[0].referenceScriptHash !== fam.verifier.hash) throw Error("S4 does not carry the verifier script")
  if (s5.registration?.scriptHash !== fam.verifier.hash || s5.registration.rewardAddress !== fam.verifier.reward) throw Error("S5 does not register the verifier")
  if (pin(draft) !== draft.manifestDigest) throw Error("public manifest does not pin to the draft digest")
  return fam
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

/**
 * The registration S5 made, from the provider's txs/<hash>/stakes: exactly
 * one entry, a registration of the declared reward address.
 */
export function checkRegistration(stakes, rewardAddress) {
  if (!Array.isArray(stakes) || stakes.length !== 1) return "S5 must register exactly one credential on chain"
  const [s] = stakes
  if (s.address !== rewardAddress || s.registration !== true) return "S5 on chain is not the verifier's registration"
  return null
}

/**
 * The verifier has no parameters, so its credential is the same in every
 * release, and the verifier refuses deregistration: once any release has
 * registered it, it stays registered and a new S5 is rejected by the ledger.
 * When S5 is not on chain, this accepts the credential's existing
 * registration instead: it must be the only registration event ever recorded
 * for that reward address, a registration, and its transaction must hold
 * exactly that registration at depth >= 3. Returns null when there is none.
 */
export async function existingRegistration(provider, tip, rewardAddress) {
  const account = await getOrNull(provider, "accounts/" + rewardAddress)
  if (!account?.registered) return null
  const events = await provider.get(`accounts/${rewardAddress}/registrations`)
  if (!Array.isArray(events) || events.length !== 1 || events[0].action !== "registered" || !/^[0-9a-f]{64}$/.test(events[0].tx_hash ?? ""))
    return { status: "mismatch", reason: "the verifier credential's registration history is not a single registration" }
  const txHash = events[0].tx_hash
  const tx = await provider.get("txs/" + txHash)
  const why = checkRegistration(await provider.get(`txs/${txHash}/stakes`), rewardAddress)
  const depth = Number(tip.height) - Number(tx.block_height) + 1
  const base = { txHash, existing: true, depth, block: tx.block, slot: String(tx.slot), height: Number(tx.block_height) }
  if (why || tx.valid_contract !== true) return { ...base, status: "mismatch", reason: why ?? "registration transaction failed" }
  if (depth < CONFIRM_DEPTH) return { ...base, status: "included", reason: `depth ${depth} < ${CONFIRM_DEPTH}` }
  return { ...base, status: "confirmed", reason: "verifier already registered by an earlier transaction" }
}

/** Reads one step back from the chain. */
export async function verifyStep(provider, tip, a, ctx) {
  const { body, problems } = checkArtifact(a, ctx)
  if (problems.length) return { step: a.step, txHash: a.txHash, status: "bad_artifact", reason: problems.join("; ") }
  let tx, utxos, stakes = null, spentElsewhere = false
  try {
    tx = await getOrNull(provider, "txs/" + body.txHash)
    utxos = tx ? await provider.get(`txs/${body.txHash}/utxos`) : null
    if (tx && a.registration) stakes = await provider.get(`txs/${body.txHash}/stakes`)
    if (!tx) for (const r of [...body.inputs, ...body.collateral]) {
      const [h, ix] = r.split("#")
      const src = await getOrNull(provider, `txs/${h}/utxos`)
      const o = src?.outputs?.find(x => x.output_index === Number(ix))
      if (o?.consumed_by_tx && o.consumed_by_tx !== body.txHash && body.inputs.includes(r)) spentElsewhere = true
    }
  } catch (e) { return { step: a.step, txHash: body.txHash, status: "unavailable", reason: "provider read failed: " + e.message } }
  const r = { step: a.step, txHash: body.txHash, fee: body.fee, ...classifyChain(body, { tx, utxos, tip, inputsSpentElsewhere: spentElsewhere }) }
  if (a.registration && !tx) {
    let prior
    try { prior = await existingRegistration(provider, tip, a.registration.rewardAddress) } catch (e) { return { step: a.step, txHash: body.txHash, status: "unavailable", reason: "provider read failed: " + e.message } }
    if (prior) return { step: a.step, ...prior }
  }
  if (a.registration && ["included", "confirmed"].includes(r.status)) {
    const why = checkRegistration(stakes, a.registration.rewardAddress)
    if (why) return { ...r, status: "mismatch", reason: why }
  }
  return r
}

/** The record, from the draft, only when every step is confirmed and every protocol output is unspent. */
export function finalManifest(draft, results, artifacts, { bootstrapAddress, referenceAddress, blueprint } = {}) {
  const by = Object.fromEntries(results.map(r => [r.step, r]))
  for (const s of STEPS) if (by[s]?.status !== "confirmed") throw Error(`${s} is ${by[s]?.status ?? "unchecked"}, not confirmed`)
  const net = networkOf(draft.network)
  const [s1, s2, s3, s4] = STEPS.map(s => artifacts[s])
  const only = a => { const k = Object.keys(a.expect); if (k.length !== 1) throw Error(a.step + " must have exactly one expected output"); return k[0] }
  const settingsRef = only(s1), factoryRef = only(s2), drawRef = only(s3), verifierRef = only(s4)
  if (draft.bootstrapTx !== s2.txHash) throw Error("draft bootstrapTx is not S2")
  if (!bootstrapAddress || draft.bootstrapAddress !== bootstrapAddress) throw Error("draft bootstrap address is not the keys' bootstrap address")
  if (!referenceAddress || draft.referenceAddress !== referenceAddress || s3.expect[drawRef].address !== referenceAddress || s4.expect[verifierRef].address !== referenceAddress)
    throw Error("draft reference address is not the verification target")
  if (refOf(draft.drawReferenceRef) !== drawRef) throw Error("draft draw reference is not S3's output")
  if (refOf(draft.verifierReferenceRef) !== verifierRef) throw Error("draft verifier reference is not S4's output")
  if (draft.settings.policy + draft.settings.name !== s1.expect[settingsRef].unit || draft.settings.address !== s1.expect[settingsRef].address) throw Error("draft Settings is not S1's")
  if (draft.factoryHash + FACTORY_TOKEN_HEX !== s2.expect[factoryRef].unit) throw Error("draft factory is not S2's")
  if (refOf(draft.parameters.bootstrapRef) !== s2.inputs[0] || s2.inputs.length !== 1) throw Error("draft bootstrap out-ref is not S2's only input")
  if (draft.parameters.bootstrapRef.txHash !== s1.txHash) throw Error("the bootstrap out-ref is not S1's change")
  if (draft.network !== net.name || draft.magic !== net.magic) throw Error("draft network")
  if (!blueprint) throw Error("the record is written only after an independent rebuild from the blueprint")
  rederive(draft, artifacts, blueprint)
  for (const [step, r] of [[STEPS[0], settingsRef], [STEPS[1], factoryRef], [STEPS[2], drawRef], [STEPS[3], verifierRef]]) {
    const ix = Number(r.split("#")[1])
    if (by[step].spent?.[ix]) throw Error(`${r} is already spent by ${by[step].spent[ix]}`)
  }
  const m = {
    ...draft, status: "deployed",
    note: `SealDraw V3 on ${net.name}. Every chain field was read back at depth >= 3 with exact outputs by verify.mjs.`,
    confirmations: STEPS.map(s => ({ step: s, txHash: by[s].txHash, block: by[s].block, height: by[s].height, slot: by[s].slot, depthAtVerify: by[s].depth, ...(by[s].existing && { existing: true }) })),
  }
  if (pin(m) !== m.manifestDigest) throw Error("record does not pin to its digest")
  checkOperatorRecord(m)
  return m
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  let code = 0
  let scrub = x => String(x)
  try {
    const net = networkOf(arg("--network"))
    const dir = arg("--dir"), keysDir = arg("--keys"), only = stepName(arg("--step") ?? "all")
    if (!dir || !keysDir) throw Error("--dir and --keys are required")
    ownerOnly(keysDir)
    const addrs = readAddresses(keysDir, net.name)
    const referenceAddress = addrs.reference
    const opened = openProvider(arg("--env-file"), net.name)
    scrub = opened.scrub
    const provider = opened.provider
    const id = await checkIdentity(provider, net.name)
    const steps = only ? [only] : STEPS
    const artifacts = Object.fromEntries(STEPS.filter(s => steps.includes(s) || !only).map(s => [s, loadArtifact(dir, s)]))
    const results = []
    for (const s of steps) results.push(await verifyStep(provider, id.tip, artifacts[s], { bootstrapAddress: addrs.bootstrap, referenceAddress }))
    const pending = new Set(["not_seen", "included", "unavailable"])
    code = results.every(r => r.status === "confirmed") ? 0 : results.every(r => r.status === "confirmed" || pending.has(r.status)) ? 3 : 1
    const out = { identity: id.rows.map(([n, ok]) => `${ok ? "PASS" : "FAIL"} ${n}`), tip: id.tip, results }
    const mpath = arg("--write-manifest")
    if (mpath) {
      if (only || code !== 0) out.manifest = "not written: requires --step all and every step confirmed"
      else {
        if (existsSync(mpath)) throw Error("refusing to overwrite " + mpath)
        const blueprint = JSON.parse(readFileSync(new URL("../../../../blueprint/plutus.json", import.meta.url), "utf8"))
        const draft = JSON.parse(readFileSync(resolve(dir, "manifest.draft.json"), "utf8"))
        if (draft.network !== net.name) throw Error("the draft is for " + draft.network)
        const m = finalManifest(draft, results, artifacts, { bootstrapAddress: addrs.bootstrap, referenceAddress, blueprint })
        writeFileSync(mpath, JSON.stringify(m, null, 1) + "\n", { flag: "wx" })
        out.manifest = { path: mpath, id: m.id, manifestDigest: m.manifestDigest }
      }
    }
    console.log(JSON.stringify(out, null, 1))
  } catch (e) { console.error("ERROR " + scrub(e?.message ?? e)); code = 1 }
  process.exit(code)
}
