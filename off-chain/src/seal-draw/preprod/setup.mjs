// SealDraw Preprod setup, dry run only: builds the exact UNSIGNED setup
// transactions in dependency order against the real, pinned Preprod provider,
// with the chain's own evaluation, and writes them with their expected
// outputs, costs and a draft manifest. It never signs or submits.
//
//   node src/seal-draw/preprod/setup.mjs --env-file <provider.env> --keys <dir> --carrier-address <addr> --funding-tx <hash> --out <dir> [--ttl-min 120] [--release 1|2]
//
// --release 2 builds the V2 family (spec/seal-draw-v2.md): its own Settings,
// a referenced FactoryV2 {draw_policy, preset 2} and the V2 draw carrier, from
// a fresh funding transaction. The default (1) is the pilot, unchanged.
//
// Or, with two separately confirmed sends (e.g. 95 and 5 tADA from Lace):
//   ... --factory-funding-tx <hash> --settings-funding-tx <hash>   (instead of --funding-tx)
// each paying exactly one ADA-only output to the bootstrap key (pickSplitSeeds).
//
// Inputs are pinned, never coin-selected:
// the funding transaction pays exactly two ADA-only outputs to the bootstrap
// key (pickSeeds); the smaller (at least 5 tADA) seeds Settings, the larger
// the factory.
//   S1 Settings launch   spends the smaller output (seed, fee, collateral)
//   S2 Factory bootstrap spends the larger output (the factory seed)
//   S3 Draw carrier      spends S2's change (chained on S2's body hash) and puts
//                        the draw reference script at --carrier-address, a
//                        dedicated key that neither the bootstrap nor the
//                        worker key controls
// The factory hash depends only on S2's input; the draw policy on the factory
// hash and S1's Settings policy, both fixed before anything is submitted.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { resolve } from "node:path"
import { createHash } from "node:crypto"
import { TxBuilder, DEFAULT_PROTOCOL_PARAMETERS, DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST, mint, output, spend, validity, deserializeAddress, resolveScriptHash, mConStr0, mConStr1, serializeData } from "@meshsdk/core"
import { launchParts, settingsTypedScript, settingsScriptAddress, SETTINGS_TOKEN_NAME } from "@contracts-library/meshjs"
import { openProvider, checkIdentity, ownerOnly } from "./connect.mjs"
import { assertFreshFunding, keyOf } from "../chain/manifest.mjs"
import { applyFamily, applyFamilyV2 } from "../chain/apply.mjs"
import { factoryState, FACTORY_TOKEN_HEX, PRESET } from "../chain/abi.mjs"
import { factoryStateV2, PRESET_V2 } from "../chain/abi-v2.mjs"
import { RELEASE_TITLES } from "../chain/plans.mjs"
import { publicManifest } from "../adapters/wire.mjs"
import { slotStartMs } from "../chain/mesh.mjs"

/** Releases this setup can build. 1 (the pilot) is the default and its output is unchanged. */
export const SETUP_RELEASES = Object.freeze([1, 2])
export function releaseArg(v) {
  if (v === undefined || v === null || v === "") return 1
  if (v === "1" || v === 1) return 1
  if (v === "2" || v === 2) return 2
  throw Error("--release must be 1 or 2")
}

/** Bootstrap funding rules: two ADA-only outputs to the bootstrap key in one confirmed transaction. */
export const MIN_SETTINGS_SEED = 5_000_000n
/** Hard cap on what the setup may spend from the bootstrap role, fees and locked outputs included. */
export const BOOTSTRAP_BUDGET = 100_000_000n
/** ADA-only change the bootstrap key must keep after S1-S3 (Settings governance, fees, collateral). */
export const OPERATOR_RESERVE = 20_000_000n
/** Ledger limit and the witness allowance each setup transaction must fit with. */
export const MAX_TX_BYTES = 16_384
export const WITNESS_ALLOWANCE = 104

/**
 * The draw reference script's recipient: a canonical Preprod key address whose
 * payment key is neither the bootstrap nor the worker key, so neither routine
 * signer can select it. Returns its payment key hash.
 */
export function checkCarrierAddress(carrierAddress, addrs) {
  const carrier = keyOf(carrierAddress, "carrier address")
  if (carrier === keyOf(addrs.bootstrap, "bootstrap address")) throw Error("carrier address must not use the bootstrap key")
  if (addrs.worker && carrier === keyOf(addrs.worker, "worker address")) throw Error("carrier address must not use the worker key")
  if (addrs.worker && keyOf(addrs.worker, "worker address") === keyOf(addrs.bootstrap, "bootstrap address")) throw Error("worker and bootstrap keys must differ")
  return carrier
}
export const MIN_DEPTH = 3
export const FACTORY_LOVELACE = 2_000_000n
export const SETTINGS_PARAMS = Object.freeze({ pauseNewDraws: false, minSaleMs: 60_000, maxSaleMs: 2_592_000_000, minTicketPrice: 2_000_000 })
/** The pilot Settings value, as on-chain/lib/protocol_settings.ak and src/settings.ts encode it. */
export const settingsCurrent = (p = SETTINGS_PARAMS) => mConStr0([mConStr0([p.pauseNewDraws ? mConStr1([]) : mConStr0([]), p.minSaleMs, p.maxSaleMs, p.minTicketPrice])])
const big = (_k, v) => typeof v === "bigint" ? String(v) : v
const lovelaceOf = amount => BigInt(amount.find(a => a.unit === "lovelace")?.quantity ?? 0)

/** Frozen v1 Manifest (spec/seal-draw-api-v1.md; seal-draw-web review.ts) and its digest. */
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

/**
 * Picks the two bootstrap seeds from a funding transaction's outputs
 * (Blockfrost txs/<h>/utxos shape): ADA-only outputs to the bootstrap key,
 * no datum or script. The larger is the factory seed, the smaller the
 * Settings seed. Throws unless there are exactly two and both are unspent.
 */
export function pickSeeds(utxos, bootstrapAddress) {
  const mine = (utxos?.outputs ?? []).filter(o => !o.collateral && o.address === bootstrapAddress)
  if (mine.length !== 2) throw Error(`funding must pay exactly two outputs to the bootstrap key (found ${mine.length})`)
  for (const o of mine) {
    if (o.amount.length !== 1 || o.inline_datum || o.data_hash || o.reference_script_hash) throw Error(`funding output ${o.output_index} is not ADA-only`)
    if (o.consumed_by_tx) throw Error(`funding output ${o.output_index} is already spent`)
  }
  const [settings, factory] = [...mine].sort((x, y) => (lovelaceOf(x.amount) < lovelaceOf(y.amount) ? -1 : 1))
  if (lovelaceOf(settings.amount) < MIN_SETTINGS_SEED) throw Error("Settings seed below " + MIN_SETTINGS_SEED)
  const total = lovelaceOf(settings.amount) + lovelaceOf(factory.amount)
  if (total > BOOTSTRAP_BUDGET) throw Error(`bootstrap funding ${total} exceeds the cap ${BOOTSTRAP_BUDGET}`)
  return { factoryIndex: factory.output_index, settingsIndex: settings.output_index, total }
}

/**
 * Split funding: two separately confirmed transactions, one per role (for
 * example 95 and 5 tADA sent from Lace in two sends). Each must pay exactly
 * one ADA-only, unspent output to the bootstrap key; the Settings seed is at
 * least MIN_SETTINGS_SEED and smaller than the factory seed (the roles the
 * single-transaction mode assigns by size); the two are different
 * transactions and together stay within BOOTSTRAP_BUDGET.
 * `factory` and `settings` are Blockfrost txs/<h>/utxos replies.
 */
export function pickSplitSeeds({ factoryTx, settingsTx, factory, settings }, bootstrapAddress) {
  if (!/^[0-9a-f]{64}$/.test(factoryTx ?? "") || !/^[0-9a-f]{64}$/.test(settingsTx ?? "")) throw Error("factory and Settings funding transactions must be 64 hex")
  if (factoryTx === settingsTx) throw Error("factory and Settings funding must be different transactions (use --funding-tx for one)")
  const one = (utxos, role) => {
    const mine = (utxos?.outputs ?? []).filter(o => !o.collateral && o.address === bootstrapAddress)
    if (mine.length !== 1) throw Error(`${role} funding must pay exactly one output to the bootstrap key (found ${mine.length})`)
    const o = mine[0]
    if (o.amount.length !== 1 || o.amount[0].unit !== "lovelace" || o.inline_datum || o.data_hash || o.reference_script_hash) throw Error(`${role} funding output ${o.output_index} is not ADA-only`)
    if (o.consumed_by_tx) throw Error(`${role} funding output ${o.output_index} is already spent`)
    return o
  }
  const f = one(factory, "factory"), s = one(settings, "Settings")
  const fl = lovelaceOf(f.amount), sl = lovelaceOf(s.amount)
  if (sl < MIN_SETTINGS_SEED) throw Error("Settings seed below " + MIN_SETTINGS_SEED)
  if (!(fl > sl)) throw Error("the factory seed must be larger than the Settings seed")
  const total = fl + sl
  if (total > BOOTSTRAP_BUDGET) throw Error(`bootstrap funding ${total} exceeds the cap ${BOOTSTRAP_BUDGET}`)
  return { factoryIndex: f.output_index, settingsIndex: s.output_index, total }
}

/** Which funding mode the CLI arguments select; never mixes the two. */
export function fundingMode({ fundingTx, factoryFundingTx, settingsFundingTx }) {
  const split = factoryFundingTx != null || settingsFundingTx != null
  if (split && fundingTx != null) throw Error("use either --funding-tx or --factory-funding-tx with --settings-funding-tx, not both")
  if (split) {
    if (factoryFundingTx == null || settingsFundingTx == null) throw Error("split funding needs both --factory-funding-tx and --settings-funding-tx")
    for (const h of [factoryFundingTx, settingsFundingTx]) if (!/^[0-9a-f]{64}$/.test(h)) throw Error("funding transactions must be 64 hex")
    if (factoryFundingTx === settingsFundingTx) throw Error("factory and Settings funding must be different transactions (use --funding-tx for one)")
    return { mode: "split", factoryTx: factoryFundingTx, settingsTx: settingsFundingTx }
  }
  if (!/^[0-9a-f]{64}$/.test(fundingTx ?? "")) throw Error("--funding-tx <64 hex> is required")
  return { mode: "single", fundingTx }
}

/**
 * Builds S1–S3 from the two seeds. `newBuilder()` returns a TxBuilder (the
 * provider's in a dry run; a fixed-budget offline one for estimates).
 */
export async function buildSetup({ addrs, carrierAddress, fundingTx, seedFactory, seedSettings, tipSlot, ttlMin = 120, blueprint, newBuilder, budgetCap, reserveFloor = OPERATOR_RESERVE, release = 1 }) {
  release = releaseArg(release)
  checkCarrierAddress(carrierAddress, addrs)
  const bootstrapKey = deserializeAddress(addrs.bootstrap).pubKeyHash
  const settingsParams = { seedUtxo: { txHash: seedSettings.input.txHash, outputIndex: seedSettings.input.outputIndex }, proposeAuth: { kind: "key", hash: bootstrapKey }, applyAuth: { kind: "key", hash: bootstrapKey }, applyDelay: 0, settingsTokenName: SETTINGS_TOKEN_NAME }
  const sScript = settingsTypedScript(settingsParams)
  const settings = { policy: resolveScriptHash(sScript.code, sScript.version), name: SETTINGS_TOKEN_NAME, address: settingsScriptAddress(sScript, 0) }
  const s1Parts = launchParts({ script: sScript, seedUtxo: seedSettings, datum: { current: settingsCurrent(SETTINGS_PARAMS), next: null, nextApply: null }, applyAuth: { kind: "key", hash: bootstrapKey }, networkId: 0 })
  const s1 = await newBuilder().build(s1Parts, { payer: { changeAddress: addrs.bootstrap, utxos: [seedSettings] } })

  const bootstrapRef = { txHash: seedFactory.input.txHash, outputIndex: seedFactory.input.outputIndex }
  const fam = (release === 2 ? applyFamilyV2 : applyFamily)(blueprint, { bootstrapRef, settingsPolicy: settings.policy, settingsName: settings.name, magic: 1 })

  const invalidBefore = BigInt(tipSlot)
  const invalidHereafter = invalidBefore + BigInt(ttlMin * 60)
  // V2's factory is referenced, never spent: no admission count or deadline.
  // Its bootstrap keeps the same validity window as the pilot's, so a stale
  // S2 cannot be signed late; the V2 validator itself requires none.
  const state = release === 2
    ? { drawPolicy: fam.draw.policy, preset: BigInt(PRESET_V2.id) }
    : { drawPolicy: fam.draw.policy, preset: 1n, remaining: PRESET.maxIssued, admissionsEnd: slotStartMs(invalidBefore) + 604_800_000n }
  const factoryDatum = release === 2 ? factoryStateV2(state) : factoryState(state)
  const unit = fam.factory.hash + FACTORY_TOKEN_HEX
  const s2Parts = [
    spend.pubKey({ utxo: seedFactory }),
    mint.plutus({ script: { code: fam.factory.code, version: "V3" }, policyId: fam.factory.hash, assets: { [FACTORY_TOKEN_HEX]: 1n }, redeemer: { data: { type: "CBOR", content: serializeData(mConStr0([])) } } }),
    output({ address: fam.factory.address, value: { lovelace: FACTORY_LOVELACE, [unit]: 1n }, datum: { type: "inline", data: { type: "CBOR", content: serializeData(factoryDatum) } } }),
    validity({ invalidBefore, invalidHereafter }),
  ]
  const s2 = await newBuilder().build(s2Parts, { payer: { changeAddress: addrs.bootstrap, utxos: [seedFactory] } })

  const changes = s2.outputs.filter(o => o.change)
  if (changes.length !== 1 || changes[0].address !== addrs.bootstrap || Object.keys(changes[0].value).length !== 1) throw Error("S2 must have exactly one ADA-only change output to the bootstrap key")
  const change = changes[0], ci = change.outputIndex
  const s3 = await newBuilder().build([spend.pubKey({ utxo: change }), output({ address: carrierAddress, value: {}, scriptRef: { code: fam.draw.code, version: "V3" } })], { payer: { changeAddress: addrs.bootstrap, utxos: [change] } })
  const carrierIndex = s3.outputs.findIndex(o => o.script)
  if (carrierIndex < 0 || s3.outputs.filter(o => o.script).length !== 1) throw Error("S3 must have exactly one reference-script output")
  if (s3.outputs[carrierIndex].address !== carrierAddress) throw Error("S3 reference script is not at the carrier address")
  if (s3.outputs.some((o, i) => i !== carrierIndex && (o.address !== addrs.bootstrap || Object.keys(o.value).length !== 1))) throw Error("S3 change must be ADA-only to the bootstrap key")
  for (const [n, b] of [["S1", s1], ["S2", s2], ["S3", s3]]) if (b.tx.length / 2 + WITNESS_ALLOWANCE > MAX_TX_BYTES) throw Error(`${n} exceeds ${MAX_TX_BYTES} bytes with one witness`)
  if (s3.outputs[carrierIndex].script?.hash && s3.outputs[carrierIndex].script.hash !== fam.draw.policy) throw Error("carrier script hash is not the draw policy")

  const lv = o => BigInt(o.value.lovelace)
  const fees = { s1: BigInt(s1.fee), s2: BigInt(s2.fee), s3: BigInt(s3.fee) }
  const feeTotal = fees.s1 + fees.s2 + fees.s3
  const locked = { settings: lv(s1.outputs[0]), factory: FACTORY_LOVELACE, carrier: lv(s3.outputs[carrierIndex]) }
  const lockedTotal = locked.settings + locked.factory + locked.carrier
  const changeOuts = [...s1.outputs.filter(o => o.change), ...s3.outputs.filter(o => o.change)]
  const funded = lv({ value: { lovelace: seedSettings.output.amount.find(a => a.unit === "lovelace").quantity } }) + lv({ value: { lovelace: seedFactory.output.amount.find(a => a.unit === "lovelace").quantity } })
  const changeTotal = changeOuts.reduce((n, o) => n + lv(o), 0n)
  if (feeTotal + lockedTotal + changeTotal !== funded) throw Error("setup does not balance: fees + locked + change != funding")
  if (feeTotal + lockedTotal > (budgetCap ?? BOOTSTRAP_BUDGET)) throw Error(`setup exceeds the bootstrap budget: ${feeTotal + lockedTotal}`)
  if (changeTotal < reserveFloor) throw Error(`operator reserve ${changeTotal} below ${reserveFloor} lovelace`)

  const carrierRef = `${s3.txHash}#${carrierIndex}`
  const id = "seal-draw-preprod-" + fam.factory.hash.slice(0, 16)
  // The pilot keeps its frozen record. V2 names its validators and preset, and
  // its public manifest is the one the runtime pins (wire.mjs publicManifest).
  const releaseFields = release === 2 ? { release: { blueprintTitles: { ...RELEASE_TITLES[2] }, aiken: "1.1.24", mesh: "2.0.1" }, presetIds: [String(PRESET_V2.id)] } : {}
  const v1 = release === 2
    ? (m => ({ manifest: m, digest: manifestDigest(m) }))(publicManifest({ id, drawPolicy: fam.draw.policy, factoryHash: fam.factory.hash, drawReferenceRef: carrierRef, ...releaseFields }))
    : v1Manifest({ id, drawPolicy: fam.draw.policy, factoryHash: fam.factory.hash, carrierRef })
  return {
    steps: [
      artifact("S1-settings-launch", s1, { dependsOn: [], signer: "bootstrap", settings, settingsParams: { ...SETTINGS_PARAMS, applyDelayMs: 0, authKeyHash: bootstrapKey }, expect: { [`${s1.txHash}#0`]: { address: settings.address, lovelace: lv(s1.outputs[0]), unit: settings.policy + settings.name, datumHex: s1.prototype.body.outputs[0].plutus_data?.value?.hex } } }),
      artifact("S2-factory-bootstrap", s2, { dependsOn: ["S1 confirmed (Settings must exist before any Create; S2 bytes do not depend on S1's)"], signer: "bootstrap", factory: { hash: fam.factory.hash, address: fam.factory.address, unit, state: { ...state }, scriptBytes: fam.factory.bytes }, drawPolicy: fam.draw.policy, drawAddress: fam.draw.address, expect: { [`${s2.txHash}#0`]: { address: fam.factory.address, lovelace: FACTORY_LOVELACE, unit, datumHex: serializeData(factoryDatum) } } }),
      artifact("S3-draw-carrier", s3, { dependsOn: [`S2 ${s2.txHash} (spends its output #${ci})`], signer: "bootstrap", drawScriptBytes: fam.draw.bytes, carrierAddress, expect: { [carrierRef]: { address: carrierAddress, lovelace: lv(s3.outputs[carrierIndex]), referenceScriptHash: fam.draw.policy } } }),
    ],
    budget: {
      fundedLovelace: String(funded),
      feesLovelace: { S1: String(fees.s1), S2: String(fees.s2), S3: String(fees.s3), total: String(feeTotal) },
      lockedLovelace: { settings: String(locked.settings), factory: String(locked.factory), carrier: String(locked.carrier), total: String(lockedTotal) },
      changeLovelace: { outputs: changeOuts.map(o => `${o.txHash}#${o.outputIndex}=${o.value.lovelace}`), total: String(changeTotal) },
      collateralAtRiskLovelace: { S1: s1.prototype.body.total_collateral ?? null, S2: s2.prototype.body.total_collateral ?? null },
      minimumFundingLovelace: String(feeTotal + lockedTotal),
      reserveFloorLovelace: String(reserveFloor),
      reserveMarginLovelace: String(changeTotal - reserveFloor),
      bytesWithOneWitness: { S1: s1.tx.length / 2 + WITNESS_ALLOWANCE, S2: s2.tx.length / 2 + WITNESS_ALLOWANCE, S3: s3.tx.length / 2 + WITNESS_ALLOWANCE, limit: MAX_TX_BYTES },
      capLovelace: String(budgetCap ?? BOOTSTRAP_BUDGET),
      ...(release === 2 && { release: 2, appliedScriptBytes: { draw: fam.draw.bytes, factory: fam.factory.bytes } }),
    },
    draftManifest: {
      schema: "seal-draw/deployment/v1", status: "planned-not-on-chain",
      note: "DRAFT from unsigned setup transactions. Not deployed. Finalize only with verify.mjs after every setup transaction is confirmed at depth >= 3 with these exact outputs.",
      network: "preprod", magic: 1, testAdaOnly: true, id: v1.manifest.id, manifestDigest: v1.digest, v1: v1.manifest, ...releaseFields,
      parameters: { bootstrapRef }, settings,
      factoryHash: fam.factory.hash, factoryAddress: fam.factory.address, factoryScriptCbor: fam.factory.code,
      drawPolicy: fam.draw.policy, drawAddress: fam.draw.address, drawReferenceRef: { txHash: s3.txHash, outputIndex: carrierIndex }, bootstrapTx: s2.txHash,
      bootstrapAddress: addrs.bootstrap, drawReferenceAddress: carrierAddress,
    },
    fundingTx,
  }
}

/** Read-only dry run against the pinned provider, from a confirmed funding transaction. */
/** A funding transaction is confirmed: valid and at depth >= MIN_DEPTH below the tip. */
export function fundingDepth(tx, tipHeight, label = "funding") {
  const depth = tipHeight - Number(tx?.block_height) + 1
  if (!(tx && Number.isFinite(depth) && depth >= MIN_DEPTH && tx.valid_contract === true)) throw Error(`${label} not confirmed (depth ${depth}, valid ${tx?.valid_contract})`)
  return depth
}

export async function prepare({ envFile, keysDir, carrierAddress, fundingTx, factoryFundingTx, settingsFundingTx, ttlMin = 120, blueprintPath, release = 1 }) {
  release = releaseArg(release)
  ownerOnly(keysDir)
  const mode = fundingMode({ fundingTx, factoryFundingTx, settingsFundingTx })
  for (const h of mode.mode === "split" ? [mode.factoryTx, mode.settingsTx] : [mode.fundingTx]) assertFreshFunding(h)
  if (!carrierAddress) throw Error("--carrier-address <dedicated Preprod key address> is required")
  const { provider, scrub } = openProvider(envFile)
  try {
    const id = await checkIdentity(provider)
    const addrs = JSON.parse(readFileSync(resolve(keysDir, "addresses.json"), "utf8"))
    if (addrs.network !== "preprod" || addrs.magic !== 1) throw Error("keys are not Preprod keys")
    checkCarrierAddress(carrierAddress, addrs)
    let seeds, seedFactory, seedSettings, funding
    if (mode.mode === "single") {
      const depth = fundingDepth(await provider.get("txs/" + fundingTx), id.tip.height)
      seeds = pickSeeds(await provider.get(`txs/${fundingTx}/utxos`), addrs.bootstrap)
      ;[seedFactory] = await provider.fetchUTxOs(fundingTx, seeds.factoryIndex)
      ;[seedSettings] = await provider.fetchUTxOs(fundingTx, seeds.settingsIndex)
      funding = { txHash: fundingTx, depth, ...seeds, total: String(seeds.total) }
    } else {
      const factoryDepth = fundingDepth(await provider.get("txs/" + mode.factoryTx), id.tip.height, "factory funding")
      const settingsDepth = fundingDepth(await provider.get("txs/" + mode.settingsTx), id.tip.height, "Settings funding")
      seeds = pickSplitSeeds({ ...mode, factory: await provider.get(`txs/${mode.factoryTx}/utxos`), settings: await provider.get(`txs/${mode.settingsTx}/utxos`) }, addrs.bootstrap)
      ;[seedFactory] = await provider.fetchUTxOs(mode.factoryTx, seeds.factoryIndex)
      ;[seedSettings] = await provider.fetchUTxOs(mode.settingsTx, seeds.settingsIndex)
      funding = { mode: "split", factory: { txHash: mode.factoryTx, depth: factoryDepth, outputIndex: seeds.factoryIndex }, settings: { txHash: mode.settingsTx, depth: settingsDepth, outputIndex: seeds.settingsIndex }, total: String(seeds.total) }
    }
    const r = await buildSetup({ addrs, carrierAddress, fundingTx: mode.mode === "single" ? fundingTx : { factory: mode.factoryTx, settings: mode.settingsTx }, seedFactory, seedSettings, tipSlot: id.tip.slot, ttlMin, blueprint: JSON.parse(readFileSync(blueprintPath, "utf8")), newBuilder: () => new TxBuilder({ network: "preprod", provider }), budgetCap: seeds.total, release })
    if (BigInt(r.budget.changeLovelace.total) < OPERATOR_RESERVE) throw Error("operator reserve below 20 test ADA")
    return { identity: id.rows.map(([n, ok]) => ({ check: n, pass: ok })), tip: id.tip, funding, ...r }
  } catch (e) { throw Error(scrub(e?.stack ?? e?.message ?? e)) }
}

/**
 * Offline ESTIMATE (no provider): synthetic seeds at the bootstrap address,
 * Mesh's default Conway parameters and fixed script budgets. Fees and sizes
 * only; hashes differ from the real run because the seeds are synthetic.
 */
export const ESTIMATE_BUDGETS = Object.freeze({ settings: { mem: 122_737, steps: 44_845_068 }, factory: { mem: 124_841, steps: 48_946_997 } })
export function offlineBuilder(budget) {
  const evaluator = { evaluateTx: async () => [{ tag: "MINT", index: 0, budget }] }
  return new TxBuilder({ network: "preprod", params: DEFAULT_PROTOCOL_PARAMETERS, costModels: [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST], evaluator })
}
export async function estimate({ addrs, carrierAddress, factorySeedLovelace, settingsSeedLovelace, fundingTx = "fe".repeat(32), settingsFundingTx, tipSlot = 141_500_000, blueprint, reserveFloor, release = 1 }) {
  // With settingsFundingTx, the Settings seed is output #0 of its own transaction (split funding).
  const utxo = (i, l) => {
    const txHash = i === 1 && settingsFundingTx ? settingsFundingTx : fundingTx
    return { input: { txHash, outputIndex: i === 1 && settingsFundingTx ? 0 : i }, output: { address: addrs.bootstrap, amount: [{ unit: "lovelace", quantity: String(l) }] } }
  }
  let n = 0
  const newBuilder = () => offlineBuilder(n++ === 0 ? ESTIMATE_BUDGETS.settings : ESTIMATE_BUDGETS.factory)
  return buildSetup({ addrs, carrierAddress, reserveFloor, fundingTx, seedFactory: utxo(0, factorySeedLovelace), seedSettings: utxo(1, settingsSeedLovelace), tipSlot, blueprint, newBuilder, budgetCap: BigInt(factorySeedLovelace) + BigInt(settingsSeedLovelace), release })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  const out = arg("--out")
  if (!out) throw Error("--out <dir> is required")
  const here = new URL(".", import.meta.url).pathname
  const r = await prepare({ envFile: arg("--env-file"), keysDir: arg("--keys"), carrierAddress: arg("--carrier-address"), fundingTx: arg("--funding-tx"), factoryFundingTx: arg("--factory-funding-tx"), settingsFundingTx: arg("--settings-funding-tx"), ttlMin: Number(arg("--ttl-min") ?? 120), blueprintPath: resolve(here, "../../../../blueprint/plutus.json"), release: releaseArg(arg("--release")) })
  mkdirSync(out, { recursive: true })
  for (const s of r.steps) writeFileSync(resolve(out, s.step + ".unsigned.json"), JSON.stringify(s, big, 1) + "\n")
  writeFileSync(resolve(out, "manifest.draft.json"), JSON.stringify(r.draftManifest, big, 1) + "\n")
  writeFileSync(resolve(out, "summary.json"), JSON.stringify({ identity: r.identity, tip: r.tip, funding: r.funding, budget: r.budget, steps: r.steps.map(s => ({ step: s.step, txHash: s.txHash, fee: s.fee, bytes: s.bytes, exUnits: s.exUnits, expect: s.expect, dependsOn: s.dependsOn, validity: s.validity })) }, big, 1) + "\n")
  console.log(JSON.stringify({ out, budget: r.budget, steps: r.steps.map(s => ({ step: s.step, txHash: s.txHash, fee: s.fee, bytes: s.bytes, exUnits: s.exUnits })) }, big, 1))
}
