// Steel Draw Preprod setup, dry run only: builds the exact UNSIGNED setup
// transactions in dependency order against the real, pinned Preprod provider,
// with the chain's own evaluation, and writes them with their expected
// outputs, costs and a draft manifest. It never signs or submits.
//
//   node src/steel-draw/preprod/setup.mjs --env-file <provider.env> --keys <dir> --out <dir> [--ttl-min 120]
//
// Inputs are pinned, never coin-selected:
//   S1 Settings launch   spends the 5 tADA funding output (seed, fee, collateral)
//   S2 Factory bootstrap spends the 95 tADA funding output (the factory seed)
//   S3 Draw carrier      spends S2's change (chained on S2's body hash)
// The factory hash depends only on S2's input; the draw policy on the factory
// hash and S1's Settings policy, both fixed before anything is submitted.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { resolve } from "node:path"
import { createHash } from "node:crypto"
import { TxBuilder, mint, output, spend, validity, deserializeAddress, resolveScriptHash, mConStr0, mConStr1, serializeData } from "@meshsdk/core"
import { launchParts, settingsTypedScript, settingsScriptAddress, SETTINGS_TOKEN_NAME } from "@contracts-library/meshjs"
import { openProvider, checkIdentity, ownerOnly } from "./connect.mjs"
import { applyFamily } from "../chain/apply.mjs"
import { factoryState, FACTORY_TOKEN_HEX, PRESET } from "../chain/abi.mjs"
import { slotStartMs } from "../chain/mesh.mjs"

export const FUNDING = Object.freeze({
  txHash: "bd6edea3069c09ead87742cbf0aa47033cb3a43fae05d65c02d2e82361c35970",
  outputs: [
    { index: 0, role: "bootstrap", lovelace: 95_000_000n, use: "factory seed (S2)" },
    { index: 1, role: "bootstrap", lovelace: 5_000_000n, use: "Settings seed, fee and collateral (S1)" },
    { index: 2, role: "worker", lovelace: 75_000_000n, use: "verification deposit and fees" },
    { index: 3, role: "worker", lovelace: 5_000_000n, use: "worker collateral" },
  ],
})
export const MIN_DEPTH = 3
export const FACTORY_LOVELACE = 2_000_000n
export const SETTINGS_PARAMS = Object.freeze({ pauseNewDraws: false, minSaleMs: 60_000, maxSaleMs: 2_592_000_000, minTicketPrice: 2_000_000 })
/** The pilot Settings value, as on-chain/lib/protocol_settings.ak and src/settings.ts encode it. */
export const settingsCurrent = (p = SETTINGS_PARAMS) => mConStr0([mConStr0([p.pauseNewDraws ? mConStr1([]) : mConStr0([]), p.minSaleMs, p.maxSaleMs, p.minTicketPrice])])
/** Hard cap on what the setup may spend from the bootstrap role, fees and locked outputs included. */
export const BOOTSTRAP_BUDGET = 100_000_000n

const big = (_k, v) => typeof v === "bigint" ? String(v) : v
const lovelaceOf = amount => BigInt(amount.find(a => a.unit === "lovelace")?.quantity ?? 0)

/** Frozen v1 Manifest (spec/steel-draw-api-v1.md; steel-draw-web review.ts) and its digest. */
export function v1Manifest({ id, drawPolicy, factoryHash, carrierRef }) {
  const m = {
    id, policy: drawPolicy, scriptHex: "70" + drawPolicy, factoryHex: "70" + factoryHash,
    factoryUnit: factoryHash + FACTORY_TOKEN_HEX, scriptRefs: [carrierRef],
    preset: { id: "1", price: "5000000", receiptAda: "3000000", seed: "3000000", potReserve: "8000000", rootReserve: "3000000", capacity: 8, saleSeconds: 900, sealSeconds: 180, refundSeconds: 7200, iterations: 1024 },
  }
  return { manifest: m, digest: manifestDigest(m) }
}
const sortKeys = x => Array.isArray(x) ? x.map(sortKeys) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map(k => [k, sortKeys(x[k])])) : x
export const manifestDigest = m => createHash("sha256").update(JSON.stringify(sortKeys(m)), "utf8").digest("hex")

/** Summary of a built transaction: what must hold on chain once it is confirmed. */
function artifact(step, built, extra) {
  const body = built.prototype.body
  return {
    step, txHash: built.txHash, unsignedCborHex: built.tx, bytes: built.tx.length / 2, bytesWithOneWitness: built.tx.length / 2 + 104,
    fee: String(built.fee), exUnits: built.exUnits ?? null, redeemers: built.redeemers ?? [],
    inputs: body.inputs.map(i => `${i.transaction_id}#${i.index}`),
    collateral: body.collateral ? { inputs: body.collateral.map(i => `${i.transaction_id}#${i.index}`), total: body.total_collateral ?? null, returnLovelace: body.collateral_return?.amount?.coin ?? null } : null,
    validity: { invalidBefore: body.validity_start_interval ?? null, invalidHereafter: body.ttl ?? null },
    requiredSigners: body.required_signers ?? [],
    mint: body.mint ?? null,
    outputs: built.outputs.map((o, i) => ({ index: i, address: o.address, value: o.value, datumHex: body.outputs[i]?.plutus_data?.value?.hex ?? null, referenceScript: o.script ?? null, change: !!o.change })),
    ...extra,
  }
}

export async function prepare({ envFile, keysDir, ttlMin = 120, blueprintPath }) {
  ownerOnly(keysDir)
  const { provider, scrub } = openProvider(envFile)
  try {
    const id = await checkIdentity(provider)
    const addrs = JSON.parse(readFileSync(resolve(keysDir, "addresses.json"), "utf8"))
    if (addrs.network !== "preprod" || addrs.magic !== 1) throw Error("keys are not Preprod keys")
    const bootstrapKey = deserializeAddress(addrs.bootstrap).pubKeyHash

    // Funding: confirmed, valid, exact, unspent.
    const ftx = await provider.get("txs/" + FUNDING.txHash)
    const futx = await provider.get(`txs/${FUNDING.txHash}/utxos`)
    const depth = id.tip.height - Number(ftx.block_height) + 1
    if (!(depth >= MIN_DEPTH && ftx.valid_contract === true)) throw Error(`funding not confirmed (depth ${depth}, valid ${ftx.valid_contract})`)
    for (const f of FUNDING.outputs) {
      const o = futx.outputs.find(x => x.output_index === f.index && !x.collateral)
      if (!o || o.address !== addrs[f.role] || lovelaceOf(o.amount) !== f.lovelace || o.amount.length !== 1 || o.inline_datum || o.data_hash || o.reference_script_hash) throw Error(`funding output ${f.index} is not exactly ${f.lovelace} lovelace to ${f.role}`)
      if (o.consumed_by_tx) throw Error(`funding output ${f.index} is already spent`)
    }
    const [seed95] = await provider.fetchUTxOs(FUNDING.txHash, 0)
    const [seed5] = await provider.fetchUTxOs(FUNDING.txHash, 1)

    // S1: new pilot Settings, owned by the bootstrap key, seeded by the 5 tADA output.
    const settingsParams = { seedUtxo: { txHash: FUNDING.txHash, outputIndex: 1 }, proposeAuth: { kind: "key", hash: bootstrapKey }, applyAuth: { kind: "key", hash: bootstrapKey }, applyDelay: 0, settingsTokenName: SETTINGS_TOKEN_NAME }
    const sScript = settingsTypedScript(settingsParams)
    const settings = { policy: resolveScriptHash(sScript.code, sScript.version), name: SETTINGS_TOKEN_NAME, address: settingsScriptAddress(sScript, 0) }
    const p = SETTINGS_PARAMS
    const s1Parts = launchParts({ script: sScript, seedUtxo: seed5, datum: { current: settingsCurrent(p), next: null, nextApply: null }, applyAuth: { kind: "key", hash: bootstrapKey }, networkId: 0 })
    const s1 = await new TxBuilder({ network: "preprod", provider }).build(s1Parts, { payer: { changeAddress: addrs.bootstrap, utxos: [seed5] } })

    // Script family from the reserved factory seed and the new Settings NFT.
    const blueprint = JSON.parse(readFileSync(blueprintPath, "utf8"))
    const fam = applyFamily(blueprint, { bootstrapRef: { txHash: FUNDING.txHash, outputIndex: 0 }, settingsPolicy: settings.policy, settingsName: settings.name, magic: 1 })

    // S2: factory bootstrap. Lower bound = current tip slot; admissions end 7 days after it.
    const invalidBefore = BigInt(id.tip.slot)
    const invalidHereafter = invalidBefore + BigInt(ttlMin * 60)
    const lowerMs = slotStartMs(invalidBefore)
    const state = { drawPolicy: fam.draw.policy, preset: 1n, remaining: PRESET.maxIssued, admissionsEnd: lowerMs + 604_800_000n }
    const unit = fam.factory.hash + FACTORY_TOKEN_HEX
    const s2Parts = [
      spend.pubKey({ utxo: seed95 }),
      mint.plutus({ script: { code: fam.factory.code, version: "V3" }, policyId: fam.factory.hash, assets: { [FACTORY_TOKEN_HEX]: 1n }, redeemer: { data: { type: "CBOR", content: serializeData(mConStr0([])) } } }),
      output({ address: fam.factory.address, value: { lovelace: FACTORY_LOVELACE, [unit]: 1n }, datum: { type: "inline", data: { type: "CBOR", content: serializeData(factoryState(state)) } } }),
      validity({ invalidBefore, invalidHereafter }),
    ]
    const s2 = await new TxBuilder({ network: "preprod", provider }).build(s2Parts, { payer: { changeAddress: addrs.bootstrap, utxos: [seed95] } })

    // S3: the draw reference-script carrier, chained on S2's change (no script runs).
    const changes = s2.outputs.filter(o => o.change)
    if (changes.length !== 1 || changes[0].address !== addrs.bootstrap || Object.keys(changes[0].value).length !== 1) throw Error("S2 must have exactly one ADA-only change output to the bootstrap key")
    const change = changes[0], ci = change.outputIndex
    const s3Parts = [
      spend.pubKey({ utxo: change }),
      output({ address: addrs.bootstrap, value: {}, scriptRef: { code: fam.draw.code, version: "V3" } }),
    ]
    const s3 = await new TxBuilder({ network: "preprod", provider }).build(s3Parts, { payer: { changeAddress: addrs.bootstrap, utxos: [change] } })
    const carrierIndex = s3.outputs.findIndex(o => o.script)
    if (carrierIndex < 0) throw Error("S3 has no reference-script output")

    const total = [s1, s2, s3].reduce((n, b) => n + BigInt(b.fee), 0n)
    const lv = o => BigInt(o.value.lovelace)
    if (s3.outputs[carrierIndex].script?.hash && s3.outputs[carrierIndex].script.hash !== fam.draw.policy) throw Error("carrier script hash is not the draw policy")
    const locked = lv(s1.outputs[0]) + FACTORY_LOVELACE + lv(s3.outputs[carrierIndex])
    if (total + locked > BOOTSTRAP_BUDGET) throw Error(`setup exceeds the bootstrap budget: ${total + locked}`)

    const carrierRef = `${s3.txHash}#${carrierIndex}`
    const v1 = v1Manifest({ id: "steel-draw-preprod-" + fam.factory.hash.slice(0, 16), drawPolicy: fam.draw.policy, factoryHash: fam.factory.hash, carrierRef })
    return {
      identity: id.rows.map(([n, ok]) => ({ check: n, pass: ok })), tip: id.tip,
      funding: { txHash: FUNDING.txHash, depth, outputs: FUNDING.outputs },
      steps: [
        artifact("S1-settings-launch", s1, { dependsOn: [], signer: "bootstrap", settings, settingsParams: { ...SETTINGS_PARAMS, applyDelayMs: 0, authKeyHash: bootstrapKey }, expect: { [`${s1.txHash}#0`]: { address: settings.address, lovelace: lv(s1.outputs[0]), unit: settings.policy + settings.name, datumHex: s1.prototype.body.outputs[0].plutus_data?.value?.hex } } }),
        artifact("S2-factory-bootstrap", s2, { dependsOn: ["S1 confirmed (Settings must exist before any Create; S2 bytes do not depend on S1's)"], signer: "bootstrap", factory: { hash: fam.factory.hash, address: fam.factory.address, unit, state: { ...state }, scriptBytes: fam.factory.bytes }, drawPolicy: fam.draw.policy, drawAddress: fam.draw.address, expect: { [`${s2.txHash}#0`]: { address: fam.factory.address, lovelace: FACTORY_LOVELACE, unit, datumHex: serializeData(factoryState(state)) } } }),
        artifact("S3-draw-carrier", s3, { dependsOn: [`S2 ${s2.txHash} (spends its output #${ci})`], signer: "bootstrap", drawScriptBytes: fam.draw.bytes, expect: { [carrierRef]: { address: addrs.bootstrap, lovelace: lv(s3.outputs[carrierIndex]), referenceScriptHash: fam.draw.policy } } }),
      ],
      budget: { feesLovelace: String(total), lockedLovelace: String(locked), capLovelace: String(BOOTSTRAP_BUDGET), bootstrapRemainingAfterSetup: String(100_000_000n - total - locked) },
      draftManifest: {
        schema: "steel-draw/deployment/v1", status: "planned-not-on-chain",
        note: "DRAFT from unsigned setup transactions. Not deployed. Finalize only with verify.mjs after every setup transaction is confirmed at depth >= 3 with these exact outputs.",
        network: "preprod", magic: 1, testAdaOnly: true, id: v1.manifest.id, manifestDigest: v1.digest, v1: v1.manifest,
        parameters: { bootstrapRef: { txHash: FUNDING.txHash, outputIndex: 0 } }, settings,
        factoryHash: fam.factory.hash, factoryAddress: fam.factory.address, factoryScriptCbor: fam.factory.code,
        drawPolicy: fam.draw.policy, drawAddress: fam.draw.address, drawReferenceRef: { txHash: s3.txHash, outputIndex: carrierIndex }, bootstrapTx: s2.txHash,
      },
    }
  } catch (e) { throw Error(scrub(e?.stack ?? e?.message ?? e)) }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  const out = arg("--out")
  if (!out) throw Error("--out <dir> is required")
  const here = new URL(".", import.meta.url).pathname
  const r = await prepare({ envFile: arg("--env-file"), keysDir: arg("--keys"), ttlMin: Number(arg("--ttl-min") ?? 120), blueprintPath: resolve(here, "../../../../blueprint/plutus.json") })
  mkdirSync(out, { recursive: true })
  for (const s of r.steps) writeFileSync(resolve(out, s.step + ".unsigned.json"), JSON.stringify(s, big, 1) + "\n")
  writeFileSync(resolve(out, "manifest.draft.json"), JSON.stringify(r.draftManifest, big, 1) + "\n")
  writeFileSync(resolve(out, "summary.json"), JSON.stringify({ identity: r.identity, tip: r.tip, funding: r.funding, budget: r.budget, steps: r.steps.map(s => ({ step: s.step, txHash: s.txHash, fee: s.fee, bytes: s.bytes, exUnits: s.exUnits, expect: s.expect, dependsOn: s.dependsOn, validity: s.validity })) }, big, 1) + "\n")
  console.log(JSON.stringify({ out, budget: r.budget, steps: r.steps.map(s => ({ step: s.step, txHash: s.txHash, fee: s.fee, bytes: s.bytes, exUnits: s.exUnits })) }, big, 1))
}
