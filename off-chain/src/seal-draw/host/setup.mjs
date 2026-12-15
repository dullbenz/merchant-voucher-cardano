// SealDraw V3 setup (spec/sealdraw-v3.md, "Deployment (setup)"), dry run
// only: builds the exact UNSIGNED setup transactions of one release in
// dependency order against the pinned provider of the chosen network, and
// writes them with their expected outputs, costs and a draft deployment
// record. It never signs or submits.
//
//   keys (once per role, in one owner-only keys directory; mnemonics are written
//   to owner-only files and never printed):
//   node --import tsx src/seal-draw/host/setup.mjs keygen --network <mainnet|preprod> --role bootstrap|reference|worker --keys <dir>
//
//   what to send (no funding needed; prints the exact minimum for one transfer):
//   node --import tsx src/seal-draw/host/setup.mjs estimate --network <mainnet|preprod> --keys <dir>
//
//   build:
//   node --import tsx src/seal-draw/host/setup.mjs build --network <mainnet|preprod> --env-file <provider.env>
//        --keys <dir> --funding-tx <hash> --out <new dir>
//        [--apply-delay-ms <n>] [--seal-ms <n> --settle-ms <n> --iterations <n>   (preprod only)]
//
// Funding: ONE transaction from the owner's wallet paying exactly one
// ADA-only output, of any amount, to the bootstrap address. Setup spends
// only what S1-S5 need; the rest stays with the bootstrap key as its reserve
// (at least OPERATOR_RESERVE). A transfer below the minimum is refused with
// the exact shortfall.
//
// Steps (chain/manifest.mjs SETUP_STEPS), a chain of the bootstrap key's
// change, each signed only after the one before is confirmed at depth >= 3
// (sign.mjs):
//   S1 Settings launch       spends the transfer; mints the Settings NFT
//   S2 Factory bootstrap     spends S1's change, which is the bootstrap
//                            out-ref; mints the factory NFT with Factory{P, 3}
//   S3 Draw reference        spends S2's change; draw script at the reference key
//   S4 Verifier reference    spends S3's change; verifier script at the same address
//   S5 Verifier registration spends S4's change; registers the verifier's
//                            script credential (key deposit), witnessed by the
//                            verifier's publish handler
// The bootstrap out-ref is (S1's body hash, its change index): fixed by S1's
// unsigned bytes, so the factory hash, and with it the draw policy, is known
// before anything is submitted. Collateral, where a script runs, is the key
// input the step spends; its return goes to the bootstrap key. No step has a
// validity bound: signed bytes stay valid until their inputs are spent.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import { TxBuilder, MeshWallet, DEFAULT_PROTOCOL_PARAMETERS, DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST, certificate, mint, output, spend, deserializeAddress, resolveScriptHash, mConStr0, mConStr1, serializeData } from "@meshsdk/core"
import { launchParts, settingsTypedScript, settingsScriptAddress, SETTINGS_TOKEN_NAME } from "@contracts-library/meshjs"
import { openProvider, checkIdentity, ownerOnly } from "./connect.mjs"
import { keyOf, SCHEMA, SETUP_STEPS } from "../chain/manifest.mjs"
import { applyFamily } from "../chain/apply.mjs"
import { factoryData, networkOf, timingOf, BOUNDS, TIMING, FACTORY_TOKEN_HEX } from "../chain/abi.mjs"
import { RELEASE_TITLES } from "../chain/plans.mjs"
import { pin } from "../adapters/wire.mjs"

/** ADA-only change the bootstrap key keeps after S1-S5: it is the Settings admin and pays future Settings updates. */
export const OPERATOR_RESERVE = 20_000_000n
/** Ledger limit and the witness allowance each setup transaction must fit with. */
export const MAX_TX_BYTES = 16_384
export const WITNESS_ALLOWANCE = 104
export const MIN_DEPTH = 3
export const FACTORY_LOVELACE = 2_000_000n
/** Stake key deposit the verifier registration pays (protocol parameter key_deposit on both networks). */
export const KEY_DEPOSIT = 2_000_000n
/** What every draw may do; the record advertises these. */
export const CAPABILITIES = Object.freeze(["create", "order", "fill", "cancel", "contribute", "claim", "refund", "close", "reclaim", "burnLosing"])

/** Initial Settings: not paused, and exactly the validator's hard bounds (Settings can only narrow them later). */
export const SETTINGS_PARAMS = Object.freeze({
  pauseNewDraws: false, minSaleMs: Number(BOUNDS.minSaleMs), maxSaleMs: Number(BOUNDS.maxSaleMs), minTicketPrice: Number(BOUNDS.minPrice),
})
/** The Settings value, as on-chain/lib/protocol_settings.ak encodes it (ProtocolSettings{Params}). */
export const settingsCurrent = (p = SETTINGS_PARAMS) => mConStr0([mConStr0([p.pauseNewDraws ? mConStr1([]) : mConStr0([]), p.minSaleMs, p.maxSaleMs, p.minTicketPrice])])
/**
 * Delay between proposing and applying a Settings change. On mainnet a change
 * is public for a day before it applies; Preprod (staging) applies at once.
 */
export const APPLY_DELAY_MS = Object.freeze({ mainnet: 86_400_000, preprod: 0 })

const big = (_k, v) => typeof v === "bigint" ? String(v) : v
const lovelaceOf = amount => BigInt(amount.find(a => a.unit === "lovelace")?.quantity ?? 0)

/**
 * The release timing. Mainnet always uses the production TIMING; overrides
 * exist only for staging on Preprod (for example a short VDF to exercise the
 * whole draw quickly). Each value is a positive whole number, the deadlines
 * whole seconds.
 */
export function releaseTiming(network, { sealMs, settleMs, iterations } = {}) {
  const net = networkOf(network)
  const given = [sealMs, settleMs, iterations].filter(v => v !== undefined && v !== null && v !== "")
  if (!given.length) return timingOf(TIMING)
  if (net.name === "mainnet") throw Error("mainnet uses the production timing; --seal-ms, --settle-ms and --iterations are for preprod staging only")
  if (given.length !== 3) throw Error("give all of --seal-ms, --settle-ms and --iterations, or none")
  for (const v of given) if (!/^[1-9][0-9]{0,15}$/.test(String(v))) throw Error("timing values must be positive whole numbers")
  const t = timingOf({ sealMs, settleMs, iterations })
  if (t.sealMs % 1000n || t.settleMs % 1000n) throw Error("deadlines must be whole seconds")
  return t
}

/** The Settings apply delay: the network default, or an explicit value (mainnet may only lengthen it). */
export function applyDelayOf(network, value) {
  const net = networkOf(network)
  if (value === undefined || value === null || value === "") return APPLY_DELAY_MS[net.name]
  if (!/^(0|[1-9][0-9]{0,12})$/.test(String(value))) throw Error("--apply-delay-ms must be a whole number of milliseconds")
  const v = Number(value)
  if (net.name === "mainnet" && v < APPLY_DELAY_MS.mainnet) throw Error("mainnet Settings changes need at least a one-day apply delay")
  return v
}

/**
 * The reference scripts' holder: a canonical key address on the network
 * whose payment key is neither the bootstrap nor the worker key, so neither
 * routine signer can ever select those outputs. Returns its payment key hash.
 */
export function checkReferenceAddress(referenceAddress, addrs, net) {
  const reference = keyOf(referenceAddress, "reference address", net)
  if (reference === keyOf(addrs.bootstrap, "bootstrap address", net)) throw Error("reference address must not use the bootstrap key")
  if (addrs.worker && reference === keyOf(addrs.worker, "worker address", net)) throw Error("reference address must not use the worker key")
  if (addrs.worker && keyOf(addrs.worker, "worker address", net) === keyOf(addrs.bootstrap, "bootstrap address", net)) throw Error("worker and bootstrap keys must differ")
  return reference
}

/**
 * The keys directory's addresses.json, refused unless it is for `network`
 * and holds the bootstrap and reference keys, which must differ.
 */
export function readAddresses(keysDir, network) {
  const net = networkOf(network)
  const addrs = JSON.parse(readFileSync(resolve(keysDir, "addresses.json"), "utf8"))
  if (addrs.network !== net.name || addrs.magic !== net.magic) throw Error(`keys are not ${net.name} keys`)
  keyOf(addrs.bootstrap, "bootstrap address", net)
  if (!addrs.reference) throw Error("no reference key: run keygen --role reference first")
  checkReferenceAddress(addrs.reference, addrs, net)
  return addrs
}

/** Summary of a built transaction: what must hold on chain once it is confirmed. */
function artifact(step, built, extra) {
  const body = built.prototype.body
  return {
    step, txHash: built.txHash, unsignedCborHex: built.tx, bytes: built.tx.length / 2, bytesWithOneWitness: built.tx.length / 2 + WITNESS_ALLOWANCE,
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
 * The owner's transfer, from its transaction's outputs (Blockfrost
 * txs/<h>/utxos shape): exactly one output to the bootstrap key, ADA-only,
 * no datum or script, unspent. Any amount; whether it is enough is decided
 * against the built setup (minimumFunding).
 */
export function pickSeed(utxos, bootstrapAddress) {
  const mine = (utxos?.outputs ?? []).filter(o => !o.collateral && o.address === bootstrapAddress)
  if (mine.length !== 1) throw Error(`funding must pay exactly one output to the bootstrap key (found ${mine.length})`)
  const [o] = mine
  if (o.amount.length !== 1 || o.amount[0].unit !== "lovelace" || o.inline_datum || o.data_hash || o.reference_script_hash) throw Error(`funding output ${o.output_index} is not ADA-only`)
  if (o.consumed_by_tx) throw Error(`funding output ${o.output_index} is already spent`)
  return { outputIndex: o.output_index, lovelace: lovelaceOf(o.amount) }
}

/** --funding-tx: the one transaction that funds setup. */
export function fundingTxArg(fundingTx) {
  if (!/^[0-9a-f]{64}$/.test(fundingTx ?? "")) throw Error("--funding-tx <64 hex> is required")
  return fundingTx
}

/** Lovelace as whole ADA, rounded up. */
export const adaUp = l => (BigInt(l) + 999_999n) / 1_000_000n

/** The single ADA-only change output a chained step leaves to the bootstrap key. */
function changeOf(name, built, bootstrap) {
  const changes = built.outputs.filter(o => o.change)
  if (changes.length !== 1 || changes[0].address !== bootstrap || Object.keys(changes[0].value).length !== 1) throw Error(`${name} must have exactly one ADA-only change output to the bootstrap key`)
  return changes[0]
}

/** A step that puts exactly one reference script at the reference address. Returns its output index. */
function referenceOutput(name, built, { referenceAddress, bootstrap, hash }) {
  const i = built.outputs.findIndex(o => o.script)
  if (i < 0 || built.outputs.filter(o => o.script).length !== 1) throw Error(`${name} must have exactly one reference-script output`)
  if (built.outputs[i].address !== referenceAddress) throw Error(`${name} reference script is not at the reference address`)
  if (built.outputs[i].script?.hash && built.outputs[i].script.hash !== hash) throw Error(`${name} reference script hash is not ${hash}`)
  if (built.outputs.some((o, j) => j !== i && (o.address !== bootstrap || Object.keys(o.value).length !== 1))) throw Error(`${name} change must be ADA-only to the bootstrap key`)
  return i
}

/**
 * Builds S1-S5 from the owner's one transfer (`seed`, a Mesh UTxO at the
 * bootstrap key). `newBuilder(step)` returns a TxBuilder (over the provider in
 * a dry run; an offline one with the default parameters for estimates); both
 * evaluate scripts locally.
 */
export async function buildSetup({ network, addrs, referenceAddress = addrs.reference, fundingTx, seed, blueprint, newBuilder, reserveFloor = OPERATOR_RESERVE, timing, applyDelayMs, keyDeposit = KEY_DEPOSIT }) {
  const net = networkOf(network)
  const t = timing ?? releaseTiming(net.name)
  const delay = applyDelayOf(net.name, applyDelayMs)
  checkReferenceAddress(referenceAddress, addrs, net)
  const bootstrapKey = deserializeAddress(addrs.bootstrap).pubKeyHash
  const settingsParams = { seedUtxo: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex }, proposeAuth: { kind: "key", hash: bootstrapKey }, applyAuth: { kind: "key", hash: bootstrapKey }, applyDelay: delay, settingsTokenName: SETTINGS_TOKEN_NAME }
  const sScript = settingsTypedScript(settingsParams)
  const settings = { policy: resolveScriptHash(sScript.code, sScript.version), name: SETTINGS_TOKEN_NAME, address: settingsScriptAddress(sScript, net.id) }
  const s1Parts = launchParts({ script: sScript, seedUtxo: seed, datum: { current: settingsCurrent(SETTINGS_PARAMS), next: null, nextApply: null }, applyAuth: { kind: "key", hash: bootstrapKey }, networkId: net.id })
  const s1 = await newBuilder("S1").build(s1Parts, { payer: { changeAddress: addrs.bootstrap, utxos: [seed] } })
  if (s1.outputs[0]?.address !== settings.address) throw Error("S1 output #0 is not the Settings output")
  const c1 = changeOf("S1", s1, addrs.bootstrap)

  // The factory is parameterized by S2's input: S1's change, named by S1's unsigned body hash.
  const bootstrapRef = { txHash: c1.txHash, outputIndex: c1.outputIndex }
  if (bootstrapRef.txHash !== s1.txHash) throw Error("S1's change is not an output of S1")
  const fam = applyFamily(blueprint, { bootstrapRef, settingsPolicy: settings.policy, settingsName: settings.name, network: net.name, timing: t })

  const factoryDatum = factoryData({ drawPolicy: fam.draw.policy })
  const unit = fam.factory.hash + FACTORY_TOKEN_HEX
  const s2Parts = [
    spend.pubKey({ utxo: c1 }),
    mint.plutus({ script: { code: fam.factory.code, version: "V3" }, policyId: fam.factory.hash, assets: { [FACTORY_TOKEN_HEX]: 1n }, redeemer: { data: { type: "CBOR", content: serializeData(mConStr0([])) } } }),
    output({ address: fam.factory.address, value: { lovelace: FACTORY_LOVELACE, [unit]: 1n }, datum: { type: "inline", data: { type: "CBOR", content: serializeData(factoryDatum) } } }),
  ]
  const s2 = await newBuilder("S2").build(s2Parts, { payer: { changeAddress: addrs.bootstrap, utxos: [c1] } })
  const factoryIndex = s2.outputs.findIndex(o => o.address === fam.factory.address)
  if (factoryIndex < 0 || s2.outputs.filter(o => o.address === fam.factory.address).length !== 1) throw Error("S2 must have exactly one factory output")
  const c2 = changeOf("S2", s2, addrs.bootstrap)

  const s3 = await newBuilder("S3").build([spend.pubKey({ utxo: c2 }), output({ address: referenceAddress, value: {}, scriptRef: { code: fam.draw.code, version: "V3" } })], { payer: { changeAddress: addrs.bootstrap, utxos: [c2] } })
  const drawRefIndex = referenceOutput("S3", s3, { referenceAddress, bootstrap: addrs.bootstrap, hash: fam.draw.policy })
  const c3 = changeOf("S3", s3, addrs.bootstrap)

  const s4 = await newBuilder("S4").build([spend.pubKey({ utxo: c3 }), output({ address: referenceAddress, value: {}, scriptRef: { code: fam.verifier.code, version: "V3" } })], { payer: { changeAddress: addrs.bootstrap, utxos: [c3] } })
  const verifierRefIndex = referenceOutput("S4", s4, { referenceAddress, bootstrap: addrs.bootstrap, hash: fam.verifier.hash })
  const c4 = changeOf("S4", s4, addrs.bootstrap)

  // The verifier's publish handler accepts exactly RegisterCredential; the redeemer is unused.
  const s5Parts = [
    spend.pubKey({ utxo: c4 }),
    certificate.stakeRegistration({ stake: fam.verifier.reward, deposit: keyDeposit, witness: { plutus: { code: fam.verifier.code, version: "V3" }, redeemer: { data: { type: "CBOR", content: serializeData(mConStr0([])) } } } }),
  ]
  const s5 = await newBuilder("S5").build(s5Parts, { payer: { changeAddress: addrs.bootstrap, utxos: [c4] } })
  const c5 = changeOf("S5", s5, addrs.bootstrap)
  if (s5.outputs.length !== 1) throw Error("S5 must have only its change output")

  const all = [["S1", s1], ["S2", s2], ["S3", s3], ["S4", s4], ["S5", s5]]
  for (const [n, b] of all) if (b.tx.length / 2 + WITNESS_ALLOWANCE > MAX_TX_BYTES) throw Error(`${n} exceeds ${MAX_TX_BYTES} bytes with one witness`)

  const lv = o => BigInt(o.value.lovelace)
  const fees = Object.fromEntries(all.map(([n, b]) => [n, BigInt(b.fee)]))
  const feeTotal = Object.values(fees).reduce((a, b) => a + b, 0n)
  const locked = { settings: lv(s1.outputs[0]), factory: lv(s2.outputs[factoryIndex]), drawReference: lv(s3.outputs[drawRefIndex]), verifierReference: lv(s4.outputs[verifierRefIndex]), registrationDeposit: keyDeposit }
  const lockedTotal = Object.values(locked).reduce((a, b) => a + b, 0n)
  const funded = lovelaceOf(seed.output.amount)
  const changeTotal = lv(c5)
  if (feeTotal + lockedTotal + changeTotal !== funded) throw Error("setup does not balance: fees + locked + change != funding")
  if (changeTotal < reserveFloor) throw Error(`operator reserve ${changeTotal} below ${reserveFloor} lovelace: the transfer is short by ${reserveFloor - changeTotal} lovelace`)

  const drawReferenceRef = { txHash: s3.txHash, outputIndex: drawRefIndex }
  const verifierReferenceRef = { txHash: s4.txHash, outputIndex: verifierRefIndex }
  const draft = {
    schema: SCHEMA, status: "planned-not-on-chain",
    note: "DRAFT from unsigned setup transactions. Not deployed. Only verify.mjs writes the record, after every setup transaction is confirmed at depth >= 3 with these exact outputs.",
    id: `sealdraw-${net.name}-${fam.factory.hash.slice(0, 16)}`, network: net.name, magic: net.magic,
    capabilities: [...CAPABILITIES],
    release: { blueprintTitles: { ...RELEASE_TITLES }, aiken: "1.1.24", mesh: "2.0.1" },
    timing: { sealMs: String(t.sealMs), settleMs: String(t.settleMs), iterations: String(t.iterations) },
    parameters: { bootstrapRef }, settings,
    verifierHash: fam.verifier.hash, factoryHash: fam.factory.hash, factoryAddress: fam.factory.address,
    drawPolicy: fam.draw.policy, drawAddress: fam.draw.address,
    drawReferenceRef, verifierReferenceRef, referenceAddress, bootstrapAddress: addrs.bootstrap, bootstrapTx: s2.txHash,
    confirmations: [],
  }
  draft.manifestDigest = pin(draft)
  const ref = r => `${r.txHash}#${r.outputIndex}`
  return {
    steps: [
      artifact(SETUP_STEPS[0], s1, { dependsOn: [], signer: "bootstrap", settings, settingsParams: { ...SETTINGS_PARAMS, applyDelayMs: delay, authKeyHash: bootstrapKey }, expect: { [`${s1.txHash}#0`]: { address: settings.address, lovelace: lv(s1.outputs[0]), unit: settings.policy + settings.name, datumHex: s1.prototype.body.outputs[0].plutus_data?.value?.hex } } }),
      artifact(SETUP_STEPS[1], s2, { dependsOn: [`S1 ${s1.txHash} (spends its output #${c1.outputIndex}, the bootstrap out-ref)`], signer: "bootstrap", factory: { hash: fam.factory.hash, address: fam.factory.address, unit, drawPolicy: fam.draw.policy, scriptBytes: fam.factory.bytes }, expect: { [`${s2.txHash}#${factoryIndex}`]: { address: fam.factory.address, lovelace: FACTORY_LOVELACE, unit, datumHex: serializeData(factoryDatum) } } }),
      artifact(SETUP_STEPS[2], s3, { dependsOn: [`S2 ${s2.txHash} (spends its output #${c2.outputIndex})`], signer: "bootstrap", scriptBytes: fam.draw.bytes, referenceAddress, expect: { [ref(drawReferenceRef)]: { address: referenceAddress, lovelace: lv(s3.outputs[drawRefIndex]), referenceScriptHash: fam.draw.policy } } }),
      artifact(SETUP_STEPS[3], s4, { dependsOn: [`S3 ${s3.txHash} (spends its output #${c3.outputIndex})`], signer: "bootstrap", scriptBytes: fam.verifier.bytes, referenceAddress, expect: { [ref(verifierReferenceRef)]: { address: referenceAddress, lovelace: lv(s4.outputs[verifierRefIndex]), referenceScriptHash: fam.verifier.hash } } }),
      artifact(SETUP_STEPS[4], s5, { dependsOn: [`S4 ${s4.txHash} (spends its output #${c4.outputIndex})`], signer: "bootstrap", expect: {}, registration: { rewardAddress: fam.verifier.reward, scriptHash: fam.verifier.hash, deposit: String(keyDeposit) } }),
    ],
    budget: {
      network: net.name,
      fundedLovelace: String(funded),
      feesLovelace: { ...Object.fromEntries(Object.entries(fees).map(([k, v]) => [k, String(v)])), total: String(feeTotal) },
      lockedLovelace: { ...Object.fromEntries(Object.entries(locked).map(([k, v]) => [k, String(v)])), total: String(lockedTotal) },
      changeLovelace: { outputs: [`${c5.txHash}#${c5.outputIndex}=${c5.value.lovelace}`], total: String(changeTotal) },
      collateralAtRiskLovelace: Object.fromEntries(all.map(([n, b]) => [n, b.prototype.body.total_collateral ?? null])),
      spentLovelace: String(feeTotal + lockedTotal),
      minimumFundingLovelace: String(feeTotal + lockedTotal + reserveFloor),
      reserveFloorLovelace: String(reserveFloor),
      reserveMarginLovelace: String(changeTotal - reserveFloor),
      bytesWithOneWitness: { ...Object.fromEntries(all.map(([n, b]) => [n, b.tx.length / 2 + WITNESS_ALLOWANCE])), limit: MAX_TX_BYTES },
      scriptBytes: { draw: fam.draw.bytes, verifier: fam.verifier.bytes, factory: fam.factory.bytes },
    },
    draftManifest: draft,
    fundingTx,
  }
}

/** A funding transaction is confirmed: valid and at depth >= MIN_DEPTH below the tip. */
export function fundingDepth(tx, tipHeight, label = "funding") {
  const depth = tipHeight - Number(tx?.block_height) + 1
  if (!(tx && Number.isFinite(depth) && depth >= MIN_DEPTH && tx.valid_contract === true)) throw Error(`${label} not confirmed (depth ${depth}, valid ${tx?.valid_contract})`)
  return depth
}

/** A synthetic Mesh UTxO at `out-ref` holding `lovelace` at the bootstrap key. */
const seedAt = (ref, address, lovelace) => ({ input: { txHash: ref.txHash, outputIndex: ref.outputIndex }, output: { address, amount: [{ unit: "lovelace", quantity: String(lovelace) }] } })

/**
 * The exact smallest transfer, at the transfer's out-ref `seedRef`, that
 * builds S1-S5 and leaves at least `reserveFloor` with the bootstrap key.
 * The hashes depend on the out-ref, the fees slightly on the change amounts'
 * byte widths, so it builds at a large amount first, then at the candidate
 * until the remaining change equals the floor.
 */
export async function minimumFunding({ seedRef, addrs, reserveFloor = OPERATOR_RESERVE, ...args }) {
  const at = async lovelace => {
    const r = await buildSetup({ ...args, addrs, seed: seedAt(seedRef, addrs.bootstrap, lovelace), reserveFloor: 0n })
    return { r, change: BigInt(r.budget.changeLovelace.total) }
  }
  const probe = await at(1_000_000_000_000n)
  let need = BigInt(probe.r.budget.spentLovelace) + reserveFloor
  let best = null
  for (let i = 0; i < 6; i++) {
    const { r, change } = await at(need)
    if (change >= reserveFloor && (best === null || need < best.need)) best = { need, plan: r }
    if (change === reserveFloor) break
    need += reserveFloor - change
  }
  if (!best) throw Error("could not determine the minimum funding")
  return best
}

/** The setup's summary for the owner: what to send, what remains, what can come back. */
export function fundingReport(budget, network) {
  const net = networkOf(network)
  const unit = net.name === "mainnet" ? "ADA" : "tADA"
  const L = budget.lockedLovelace
  return {
    network: net.name,
    minimumLovelace: budget.minimumFundingLovelace,
    sendWholeAda: String(adaUp(budget.minimumFundingLovelace)) + " " + unit,
    spentLovelace: budget.spentLovelace,
    remainsWithBootstrapLovelace: String(BigInt(budget.fundedLovelace) - BigInt(budget.spentLovelace)),
    remainsIfSendWholeAdaLovelace: String(adaUp(budget.minimumFundingLovelace) * 1_000_000n - BigInt(budget.spentLovelace)),
    recoverable: [
      { item: "reserve (bootstrap change)", lovelace: budget.changeLovelace.total, how: "any time, by the bootstrap key; it also pays Settings updates" },
      { item: "Settings output", lovelace: L.settings, how: "only by closing Settings (burns its NFT, ends new draws for the release), by the bootstrap key" },
      { item: "draw reference output", lovelace: L.drawReference, how: "by the reference key, only after the release is retired: every draw needs it" },
      { item: "verifier reference output", lovelace: L.verifierReference, how: "by the reference key, only after the release is retired: every verification needs it" },
      { item: "factory output", lovelace: L.factory, how: "never: the factory script refuses every spend" },
      { item: "verifier registration deposit", lovelace: L.registrationDeposit, how: "never: the verifier refuses deregistration" },
    ],
    feesLovelace: budget.feesLovelace.total,
  }
}

/** Read-only dry run against the pinned provider of `network`, from the owner's confirmed transfer. */
export async function prepare({ network, envFile, keysDir, fundingTx, blueprintPath, timing, applyDelayMs }) {
  const net = networkOf(network)
  ownerOnly(keysDir)
  fundingTxArg(fundingTx)
  const { provider, scrub } = openProvider(envFile, net.name)
  try {
    const id = await checkIdentity(provider, net.name)
    if (BigInt(id.params.key_deposit) !== KEY_DEPOSIT) throw Error(`key deposit is ${id.params.key_deposit}, not ${KEY_DEPOSIT}`)
    const addrs = readAddresses(keysDir, net.name)
    const depth = fundingDepth(await provider.get("txs/" + fundingTx), id.tip.height)
    const pick = pickSeed(await provider.get(`txs/${fundingTx}/utxos`), addrs.bootstrap)
    const [seed] = await provider.fetchUTxOs(fundingTx, pick.outputIndex)
    if (!seed || lovelaceOf(seed.output.amount) !== pick.lovelace) throw Error("the transfer output could not be read back")
    const args = {
      network: net.name, addrs, fundingTx, blueprint: JSON.parse(readFileSync(blueprintPath, "utf8")),
      newBuilder: () => new TxBuilder({ network: net.name, provider }), timing: releaseTiming(net.name, timing), applyDelayMs,
    }
    const min = await minimumFunding({ ...args, seedRef: seed.input })
    if (pick.lovelace < min.need)
      throw Error(`the transfer of ${pick.lovelace} lovelace is short by ${min.need - pick.lovelace} lovelace: send at least ${min.need} lovelace (${adaUp(min.need)} ${net.name === "mainnet" ? "ADA" : "tADA"}) in one output`)
    const r = await buildSetup({ ...args, seed })
    r.budget.minimumFundingLovelace = String(min.need)
    return { identity: id.rows.map(([n, ok]) => ({ check: n, pass: ok })), tip: id.tip, funding: { txHash: fundingTx, outputIndex: pick.outputIndex, depth, lovelace: String(pick.lovelace) }, report: fundingReport(r.budget, net.name), ...r }
  } catch (e) { throw Error(scrub(e?.stack ?? e?.message ?? e)) }
}

/**
 * Offline builder: Mesh's default Conway parameters, whose fee, deposit and
 * min-UTxO values equal Preprod's and mainnet's (44 + 155,381 lovelace,
 * 4,310 per UTxO byte, 15 per reference-script byte, 2 ADA key deposit), and
 * its local script evaluator.
 */
export function offlineBuilder(network) {
  return new TxBuilder({ network: networkOf(network).name, params: DEFAULT_PROTOCOL_PARAMETERS, costModels: [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST] })
}
/** Offline ESTIMATE from a synthetic transfer of `seedLovelace` (hashes differ from the real run). */
export async function estimate({ network = "preprod", addrs, referenceAddress, seedLovelace, fundingTx = "fe".repeat(32), outputIndex = 0, blueprint, reserveFloor, timing, applyDelayMs }) {
  return buildSetup({
    network, addrs, referenceAddress, reserveFloor, fundingTx, timing, applyDelayMs,
    seed: seedAt({ txHash: fundingTx, outputIndex }, addrs.bootstrap, seedLovelace), blueprint,
    newBuilder: () => offlineBuilder(network),
  })
}
/** Offline minimum for one transfer (synthetic out-ref; the real one differs by at most a few hundred lovelace). */
export async function estimateMinimum({ network = "preprod", addrs, referenceAddress, fundingTx = "fe".repeat(32), outputIndex = 0, blueprint, reserveFloor, timing, applyDelayMs }) {
  const r = await minimumFunding({ network, addrs, referenceAddress, reserveFloor, fundingTx, timing, applyDelayMs, blueprint, seedRef: { txHash: fundingTx, outputIndex }, newBuilder: () => offlineBuilder(network) })
  return { need: r.need, plan: r.plan, report: fundingReport({ ...r.plan.budget, minimumFundingLovelace: String(r.need) }, network) }
}

export const KEY_ROLES = Object.freeze(["bootstrap", "reference", "worker"])
/**
 * Creates a fresh key for `role` in `keysDir` (owner-only): the mnemonic in
 * <role>.mnemonic (mode 0600, never printed) and its address in
 * addresses.json. Refuses to replace an existing key and a key whose payment
 * key equals another role's.
 */
export async function keygen({ network, role, keysDir }) {
  const net = networkOf(network)
  if (!KEY_ROLES.includes(role)) throw Error("--role must be " + KEY_ROLES.join(", "))
  if (!keysDir) throw Error("--keys <dir> is required")
  if (!existsSync(keysDir)) mkdirSync(keysDir, { recursive: true, mode: 0o700 })
  ownerOnly(keysDir)
  const file = resolve(keysDir, "addresses.json")
  const addrs = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { network: net.name, magic: net.magic }
  if (addrs.network !== net.name || addrs.magic !== net.magic) throw Error(`keys directory is for ${addrs.network}, not ${net.name}`)
  if (addrs[role] || existsSync(resolve(keysDir, role + ".mnemonic"))) throw Error(`a ${role} key already exists here`)
  const words = MeshWallet.brew()
  const wallet = new MeshWallet({ networkId: net.id, key: { type: "mnemonic", words } })
  await wallet.init?.()
  const address = await wallet.getChangeAddress()
  const key = keyOf(address, role + " address", net)
  for (const other of KEY_ROLES) if (addrs[other] && keyOf(addrs[other], other + " address", net) === key) throw Error(`the new ${role} key equals the ${other} key`)
  writeFileSync(resolve(keysDir, role + ".mnemonic"), words.join(" ") + "\n", { flag: "wx", mode: 0o600 })
  writeFileSync(file, JSON.stringify({ ...addrs, [role]: address }, null, 1) + "\n", { mode: 0o600 })
  return { role, address, network: net.name }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  const command = process.argv[2]
  const here = new URL(".", import.meta.url).pathname
  const blueprintPath = resolve(here, "../../../../blueprint/plutus.json")
  const timing = { sealMs: arg("--seal-ms"), settleMs: arg("--settle-ms"), iterations: arg("--iterations") }
  try {
    if (command === "keygen") {
      const r = await keygen({ network: arg("--network"), role: arg("--role"), keysDir: arg("--keys") })
      console.log(JSON.stringify(r, null, 1))
    } else if (command === "estimate") {
      const network = networkOf(arg("--network")).name
      ownerOnly(arg("--keys"))
      const addrs = readAddresses(arg("--keys"), network)
      const r = await estimateMinimum({ network, addrs, blueprint: JSON.parse(readFileSync(blueprintPath, "utf8")), timing: releaseTiming(network, timing), applyDelayMs: arg("--apply-delay-ms") })
      console.log(JSON.stringify({ bootstrap: addrs.bootstrap, reference: addrs.reference, ...r.report }, null, 1))
    } else if (command === "build") {
      const out = arg("--out")
      if (!out) throw Error("--out <new dir> is required")
      if (existsSync(out)) throw Error("refusing to reuse " + out)
      const r = await prepare({
        network: arg("--network"), envFile: arg("--env-file"), keysDir: arg("--keys"), fundingTx: arg("--funding-tx"),
        blueprintPath, timing, applyDelayMs: arg("--apply-delay-ms"),
      })
      mkdirSync(out, { recursive: true, mode: 0o700 })
      for (const s of r.steps) writeFileSync(resolve(out, s.step + ".unsigned.json"), JSON.stringify(s, big, 1) + "\n")
      writeFileSync(resolve(out, "manifest.draft.json"), JSON.stringify(r.draftManifest, big, 1) + "\n")
      writeFileSync(resolve(out, "summary.json"), JSON.stringify({ identity: r.identity, tip: r.tip, funding: r.funding, report: r.report, budget: r.budget, steps: r.steps.map(s => ({ step: s.step, txHash: s.txHash, fee: s.fee, bytes: s.bytes, exUnits: s.exUnits, expect: s.expect, dependsOn: s.dependsOn })) }, big, 1) + "\n")
      console.log(JSON.stringify({ out, report: r.report, steps: r.steps.map(s => ({ step: s.step, txHash: s.txHash, fee: s.fee, bytes: s.bytes, exUnits: s.exUnits })) }, big, 1))
    } else throw Error("usage: setup.mjs keygen|estimate|build (see the header)")
  } catch (e) { console.error("REFUSED " + (e?.message ?? e)); process.exit(1) }
}
