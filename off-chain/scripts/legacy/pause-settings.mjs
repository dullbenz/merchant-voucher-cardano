#!/usr/bin/env node
// Pause new draws on a retired SealDraw release (V1 or V2) on Cardano Preprod.
//
// It sets the release's ContractsLibrary Settings `pause_new_draws` to True
// through the library's two-step flow, and changes nothing else: the other
// params stay as they are, and the Settings NFT stays in the same lineage
// (the same parameterised script, address and policy).
//
//   node scripts/legacy/pause-settings.mjs --manifest <manifest.json> --keys <dir>
//        --step propose|apply --out <new file> [--dry-run] [--submit]
//
//   --keys    a directory holding bootstrap.mnemonic and addresses.json
//             ({"network":"preprod","magic":1,"bootstrap":"addr_test1..."}),
//             both owner-only. The mnemonic is read only inside this process,
//             only to derive the key and sign; it is never printed, logged or
//             written anywhere.
//   --dry-run builds and checks the transaction but never signs. The admin key
//             is still derived from the mnemonic, to report whether it matches.
//   --submit  submits the signed transaction through Koios /submittx. Without
//             it, the signed transaction is only written to --out.
//   --evaluator offline (default) builds with Mesh's local Scalus evaluator
//             (the `scalus` dev dependency); koios builds with Koios' Ogmios
//             evaluateTransaction, for an install without dev dependencies.
//             Either way the result is cross-checked with Koios' Ogmios.
//
// Runs with plain node (>= 22) from the repo's off-chain directory, so that
// @meshsdk/* and @contracts-library/meshjs resolve from off-chain/node_modules.
// Chain access is the public Koios Preprod API only (no key, no .env).
//
// What it takes from the manifest: `settings` (policy, name, address),
// `bootstrapAddress` (the Settings admin key) and the `S1-settings-launch`
// confirmation (whose single input is the Settings one-shot seed). The
// Settings params are re-derived from those and must reproduce the
// manifest's policy and address exactly, else nothing is built.
//
// Checks before signing (any failure: nothing is signed):
//   - network magic 1 (Koios' Ogmios genesis) and Preprod addresses;
//   - the Settings UTxO at the manifest address holds the manifest's NFT, and
//     it is the only UTxO there that does;
//   - the decoded current params equal EXPECTED_PARAMS apart from the pause flag;
//   - the new datum differs only in the pending fields (propose) or only in
//     `pause_new_draws` with the pending fields cleared (apply);
//   - the key from the mnemonic is the Settings auth key, and its address is
//     the one in addresses.json;
//   - the fee is under 1 tADA;
//   - no script other than Settings, no mint, withdrawal, certificate,
//     governance action or reference input; one redeemer, spending Settings;
//   - every other input, collateral and change belongs to the admin key only.
// Apply is refused until the proposal's apply time has passed; propose prints
// that earliest apply time.
import { readFileSync, writeFileSync, statSync } from "node:fs"
import { resolve } from "node:path"
import {
  TxBuilder, MeshWallet, deserializeAddress, deserializeDatum, mConStr0, mConStr1,
  resolveScriptHash, serializeData, signedKeyHashes,
} from "@meshsdk/core"
import { deserializeTx, resolveTxHash } from "@meshsdk/core-cst"
import {
  applyParts, proposeParts, proposalTiming, settingsTypedScript, settingsScriptAddress,
  settingsDatumToData, SETTINGS_TOKEN_NAME,
} from "@contracts-library/meshjs"

// SD_KOIOS_BASE: optional override (an http(s) URL ending in "/") for a
// forwarding proxy, e.g. when this host's Koios quota is used up.
export const KOIOS = (() => {
  const v = process.env.SD_KOIOS_BASE
  if (v === undefined || v === "") return "https://preprod.koios.rest/api/v1/"
  if (!/^https?:\/\/[^/?#\s]+\/(?:[^?#\s]*\/)?$/.test(v)) throw Error("SD_KOIOS_BASE must be an http(s) URL ending in /")
  return v
})()
export const PREPROD_MAGIC = 1
/** The fee ceiling: strictly below 1 tADA. */
export const MAX_FEE = 1_000_000n
/** How long a propose stays valid (as origin/main off-chain/src/settings.ts). */
export const PROPOSE_TTL_MS = 180_000
/** Both releases were launched with apply delay 0 (origin/main preprod/setup.mjs). */
export const APPLY_DELAY_MS = 0
/** The params both releases launched with (origin/main preprod/setup.mjs SETTINGS_PARAMS). */
export const EXPECTED_PARAMS = Object.freeze({ pauseNewDraws: false, minSaleMs: 60_000, maxSaleMs: 2_592_000_000, minTicketPrice: 2_000_000 })
export const STEPS = Object.freeze(["propose", "apply"])

// ---------------------------------------------------------------- Datum
//
// SettingsDatum = Constr 0 [current, Option next, Option next_apply]
// current/next  = ProtocolSettings { params: Params { pause_new_draws: Bool,
//                 min_sale_ms: Int, max_sale_ms: Int, min_ticket_price: Int } }
//               = Constr 0 [Constr 0 [Bool, Int, Int, Int]], False = Constr 0 [], True = Constr 1 []
// Option        = Some x: Constr 0 [x], None: Constr 1 []

const PARAM_KEYS = ["pauseNewDraws", "minSaleMs", "maxSaleMs", "minTicketPrice"]

export function paramsData(p) {
  for (const k of ["minSaleMs", "maxSaleMs", "minTicketPrice"]) if (!Number.isSafeInteger(p[k])) throw Error(`${k} must be an integer`)
  if (typeof p.pauseNewDraws !== "boolean") throw Error("pauseNewDraws must be a boolean")
  return mConStr0([mConStr0([p.pauseNewDraws ? mConStr1([]) : mConStr0([]), p.minSaleMs, p.maxSaleMs, p.minTicketPrice])])
}

/** { current, pending: null | { params, applyAfter } } -> inline datum CBOR hex. */
export function encodeSettingsDatum(state) {
  return serializeData(settingsDatumToData({
    current: paramsData(state.current),
    next: state.pending ? paramsData(state.pending.params) : null,
    nextApply: state.pending ? state.pending.applyAfter : null,
  }))
}

const ctor = v => (typeof v?.constructor === "number" || typeof v?.constructor === "bigint") ? Number(v.constructor) : null
const int = v => {
  if (typeof v?.int !== "number" && typeof v?.int !== "bigint") throw Error("Settings datum: expected an integer")
  const n = Number(v.int)
  if (!Number.isSafeInteger(n)) throw Error("Settings datum: integer out of range")
  return n
}
function decodeParams(v) {
  const inner = v?.fields?.[0], f = inner?.fields
  if (ctor(v) !== 0 || v.fields.length !== 1 || ctor(inner) !== 0 || f?.length !== 4) throw Error("Settings datum: value is not a ProtocolSettings record")
  const flag = ctor(f[0])
  if ((flag !== 0 && flag !== 1) || f[0].fields?.length !== 0) throw Error("Settings datum: pause_new_draws is not a Bool")
  return { pauseNewDraws: flag === 1, minSaleMs: int(f[1]), maxSaleMs: int(f[2]), minTicketPrice: int(f[3]) }
}
function decodeOption(v, inner) {
  if (ctor(v) === 1 && v.fields?.length === 0) return null
  if (ctor(v) === 0 && v.fields?.length === 1) return inner(v.fields[0])
  throw Error("Settings datum: not an Option")
}

/** Inline datum CBOR hex -> { current, pending }. Strict: re-encoding must give the same bytes. */
export function decodeSettingsDatum(cborHex) {
  const json = deserializeDatum(cborHex)
  if (ctor(json) !== 0 || json.fields?.length !== 3) throw Error("Settings datum: not a SettingsDatum")
  const current = decodeParams(json.fields[0])
  const next = decodeOption(json.fields[1], decodeParams)
  const nextApply = decodeOption(json.fields[2], int)
  if ((next === null) !== (nextApply === null)) throw Error("Settings datum: next and next_apply disagree")
  const state = { current, pending: next ? { params: next, applyAfter: nextApply } : null }
  if (encodeSettingsDatum(state) !== cborHex.toLowerCase()) throw Error("Settings datum: non-canonical encoding")
  return state
}

const sameParams = (a, b) => PARAM_KEYS.every(k => a[k] === b[k])
/** The keys on which two params differ. */
export const paramsDiff = (a, b) => PARAM_KEYS.filter(k => a[k] !== b[k])

/** The current params equal the expected ones apart from the pause flag. */
export function checkCurrentParams(current, expected = EXPECTED_PARAMS) {
  const diff = paramsDiff(current, expected).filter(k => k !== "pauseNewDraws")
  return diff.length ? [`current params differ from the expected ones in ${diff.join(", ")}`] : []
}

/**
 * The datum the step must produce from `old`, or a refusal. Propose: current
 * unchanged, pending = current with the pause flag True, applyAfter as given.
 * Apply: current = the pending value, which must be the old current with only
 * the pause flag set; pending cleared.
 */
export function plannedDatum(step, old, { applyAfter } = {}) {
  if (step === "propose") {
    if (old.current.pauseNewDraws) throw Error("new draws are already paused: nothing to propose")
    if (old.pending) throw Error("a proposal is already pending: apply or inspect it first, do not overwrite it")
    if (!Number.isSafeInteger(applyAfter)) throw Error("propose needs its applyAfter")
    return { current: { ...old.current }, pending: { params: { ...old.current, pauseNewDraws: true }, applyAfter } }
  }
  if (step === "apply") {
    if (!old.pending) throw Error("no pending proposal to apply")
    const diff = paramsDiff(old.pending.params, old.current)
    if (!(diff.length === 1 && diff[0] === "pauseNewDraws" && old.pending.params.pauseNewDraws === true)) {
      throw Error("the pending proposal is not exactly `pause_new_draws = True` (differs in " + (diff.join(", ") || "nothing") + ")")
    }
    return { current: { ...old.pending.params }, pending: null }
  }
  throw Error("--step must be propose or apply")
}

/** The new datum differs from the old exactly as the step allows. Returns problems. */
export function checkNewDatum(step, old, next) {
  const p = []
  if (step === "propose") {
    if (!sameParams(next.current, old.current)) p.push("propose changed the current params")
    if (!next.pending) p.push("propose wrote no pending value")
    else {
      const d = paramsDiff(next.pending.params, old.current)
      if (!(d.length === 1 && d[0] === "pauseNewDraws" && next.pending.params.pauseNewDraws === true)) p.push("the proposed value is not the current one with pause_new_draws = True")
    }
  } else if (step === "apply") {
    if (next.pending) p.push("apply left a pending value")
    const d = paramsDiff(next.current, old.current)
    if (!(d.length === 1 && d[0] === "pauseNewDraws" && next.current.pauseNewDraws === true)) p.push("apply changed more than pause_new_draws, or did not set it")
    if (!old.pending || !sameParams(next.current, old.pending.params)) p.push("apply did not make the pending value current")
  } else p.push("unknown step")
  return p
}

// ---------------------------------------------------------------- Settings params

/** The payment key hash of a key address, or an error. */
export function paymentKeyHash(address) {
  const { pubKeyHash, scriptHash } = deserializeAddress(address)
  if (!pubKeyHash || scriptHash) throw Error("not a key address: " + address)
  return pubKeyHash
}

/** The SettingsParams for a seed, admin key and delay (as origin/main settings.ts settingsParams). */
export function settingsParamsFor({ seedUtxo, authKeyHash, applyDelay = APPLY_DELAY_MS }) {
  const auth = { kind: "key", hash: authKeyHash }
  return { seedUtxo, proposeAuth: auth, applyAuth: auth, applyDelay, settingsTokenName: SETTINGS_TOKEN_NAME }
}

/**
 * Re-derive the Settings script from the launch's seed and the admin key; it
 * must reproduce the manifest's policy and address. Returns { script, params, policy, address }.
 */
export function deriveSettings(manifest, launchInputs) {
  const s = manifest.settings
  if (s?.name !== SETTINGS_TOKEN_NAME) throw Error("manifest Settings name is not \"settings\"")
  const authKeyHash = paymentKeyHash(manifest.bootstrapAddress)
  const found = []
  for (const seedUtxo of launchInputs) {
    const params = settingsParamsFor({ seedUtxo, authKeyHash })
    const script = settingsTypedScript(params)
    const policy = resolveScriptHash(script.code, script.version)
    if (policy === s.policy) found.push({ script, params, policy, address: settingsScriptAddress(script, 0) })
  }
  if (found.length !== 1) throw Error(`no launch input reproduces the manifest Settings policy ${s.policy} with admin key ${authKeyHash} and apply delay ${APPLY_DELAY_MS}`)
  if (found[0].address !== s.address) throw Error("the derived Settings address is not the manifest's")
  return found[0]
}

// ---------------------------------------------------------------- Manifest and keys

export function loadManifest(path) {
  const m = JSON.parse(readFileSync(path, "utf8"))
  if (m.network !== "preprod" || m.magic !== PREPROD_MAGIC) throw Error("manifest is not a Preprod manifest")
  if (!/^[0-9a-f]{56}$/.test(m.settings?.policy ?? "") || !String(m.settings?.address ?? "").startsWith("addr_test1w")) throw Error("manifest has no Settings policy/address")
  const launch = (m.confirmations ?? []).filter(c => c.step === "S1-settings-launch")
  if (launch.length !== 1 || !/^[0-9a-f]{64}$/.test(launch[0].txHash)) throw Error("manifest has no S1-settings-launch confirmation")
  paymentKeyHash(m.bootstrapAddress)
  return { ...m, settingsLaunchTx: launch[0].txHash }
}

/** Refuse group/world-readable secrets (as host/connect.mjs ownerOnly). */
export function ownerOnly(path) {
  const mode = statSync(path).mode & 0o777
  if (mode & 0o077) throw Error(`not owner-only (mode ${mode.toString(8)}): ${path}`)
}

/** addresses.json of a keys dir: Preprod, with a `bootstrap` key address. */
export function readAddresses(keysDir) {
  ownerOnly(keysDir)
  const a = JSON.parse(readFileSync(resolve(keysDir, "addresses.json"), "utf8"))
  if (a.network !== "preprod" || a.magic !== PREPROD_MAGIC) throw Error("addresses.json is not for Preprod")
  if (!String(a.bootstrap ?? "").startsWith("addr_test1")) throw Error("addresses.json has no bootstrap address")
  paymentKeyHash(a.bootstrap)
  return a
}

/**
 * The admin wallet from <keys>/bootstrap.mnemonic. The words stay in this
 * function's scope and the wallet; they are never returned or printed.
 */
export async function openAdminWallet(keysDir) {
  const phrase = resolve(keysDir, "bootstrap.mnemonic")
  ownerOnly(phrase)
  let wallet
  try {
    const words = readFileSync(phrase, "utf8").trim().split(/\s+/)
    wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } })
    await wallet.init?.()
  } catch { throw Error("bootstrap.mnemonic could not be opened as a wallet") }
  const address = await wallet.getChangeAddress()
  // The wallet holds the root secret: keep it in this closure, out of any
  // object that could be logged or serialised.
  return Object.freeze({ address, keyHash: paymentKeyHash(address), signTx: cbor => wallet.signTx(cbor, false, true) })
}

/** The admin key checks. Returns problems. */
export function checkAdminKey({ derivedAddress, addressesBootstrap, authKeyHash }) {
  const p = []
  if (derivedAddress !== addressesBootstrap) p.push("the key from the mnemonic does not derive the address in addresses.json")
  if (paymentKeyHash(derivedAddress) !== authKeyHash) p.push(`the key from the mnemonic (${paymentKeyHash(derivedAddress)}) is not the Settings auth key ${authKeyHash}`)
  if (paymentKeyHash(addressesBootstrap) !== authKeyHash) p.push("the addresses.json bootstrap key is not the Settings auth key")
  return p
}

// ---------------------------------------------------------------- Koios provider

/** Read-only Koios client, plus Ogmios (evaluate, genesis) and /submittx. */
export function koios(base = KOIOS, fetchImpl = fetch) {
  let last = 0
  async function call(path, { body, raw } = {}) {
    for (let attempt = 0; ; attempt++) {
      const wait = last + 300 - Date.now(); if (wait > 0) await new Promise(r => setTimeout(r, wait))
      last = Date.now()
      const res = await fetchImpl(base + path, body === undefined ? { headers: { accept: "application/json" } } : {
        method: "POST",
        headers: raw ? { "content-type": "application/cbor", accept: "application/json" } : { "content-type": "application/json", accept: "application/json" },
        body: raw ? body : JSON.stringify(body),
      })
      if ((res.status === 429 || res.status >= 502) && attempt < 5) { await new Promise(r => setTimeout(r, 1500 * (attempt + 1))); continue }
      const text = await res.text()
      if (!res.ok) throw Error(`Koios ${path} answered ${res.status}: ${text.slice(0, 400)}`)
      try { return JSON.parse(text) } catch { return text }
    }
  }
  const ogmios = async (method, params) => {
    const r = await call("ogmios", { body: { jsonrpc: "2.0", method, ...(params ? { params } : {}) } })
    if (r?.error) throw Error(`Ogmios ${method}: ${JSON.stringify(r.error).slice(0, 600)}`)
    return r.result
  }
  return { call, ogmios }
}

/** A Koios address_utxos/utxo_info row -> Mesh UTxO. */
export function toMesh(row) {
  const amount = [{ unit: "lovelace", quantity: String(row.value) }]
  for (const a of row.asset_list ?? []) amount.push({ unit: a.policy_id + a.asset_name, quantity: String(a.quantity) })
  return {
    input: { txHash: row.tx_hash, outputIndex: Number(row.tx_index) },
    output: {
      address: row.address, amount,
      ...(row.inline_datum?.bytes ? { plutusData: row.inline_datum.bytes } : {}),
      ...(row.datum_hash ? { dataHash: row.datum_hash } : {}),
      ...(row.reference_script ? { scriptRef: row.reference_script.bytes, scriptHash: row.reference_script.hash } : {}),
    },
  }
}

/** Koios epoch_params -> Mesh Protocol + cost models (V1, V2, V3). */
export function toProtocol(e) {
  const n = x => Number(x)
  const params = {
    epoch: n(e.epoch_no), minFeeA: n(e.min_fee_a), minFeeB: n(e.min_fee_b), maxBlockSize: n(e.max_block_size),
    maxTxSize: n(e.max_tx_size), maxBlockHeaderSize: n(e.max_bh_size), keyDeposit: n(e.key_deposit), poolDeposit: n(e.pool_deposit),
    decentralisation: n(e.decentralisation ?? 0), minPoolCost: String(e.min_pool_cost), priceMem: n(e.price_mem), priceStep: n(e.price_step),
    maxTxExMem: String(e.max_tx_ex_mem), maxTxExSteps: String(e.max_tx_ex_steps), maxBlockExMem: String(e.max_block_ex_mem),
    maxBlockExSteps: String(e.max_block_ex_steps), maxValSize: n(e.max_val_size), collateralPercent: n(e.collateral_percent),
    maxCollateralInputs: n(e.max_collateral_inputs), coinsPerUtxoSize: n(e.coins_per_utxo_size), minFeeRefScriptCostPerByte: n(e.min_fee_ref_script_cost_per_byte),
  }
  for (const [k, v] of Object.entries(params)) if (k !== "minPoolCost" && typeof v === "number" && !Number.isFinite(v)) throw Error("Koios epoch_params: bad " + k)
  const cm = e.cost_models ?? {}
  const costModels = ["PlutusV1", "PlutusV2", "PlutusV3"].map(k => {
    const v = cm[k]
    if (!Array.isArray(v) || v.some(x => !Number.isSafeInteger(Number(x)))) throw Error("Koios epoch_params: no " + k + " cost model")
    return v.map(Number)
  })
  return { params, costModels }
}

/**
 * The Mesh-compatible provider this tool needs, over Koios: UTxOs by address
 * and by ref, the tip, protocol params, inline datum, network magic,
 * evaluation (Ogmios evaluateTransaction) and submission.
 */
export function koiosProvider(k = koios()) {
  const utxoRows = async address => k.call("address_utxos", { body: { _addresses: [address], _extended: true } })
  return {
    network: "preprod",
    async fetchAddressUTxOs(address, asset) {
      const rows = (await utxoRows(address)).filter(r => !r.is_spent).map(toMesh)
      return asset ? rows.filter(u => u.output.amount.some(a => a.unit === asset)) : rows
    },
    async fetchUTxOs(hash, index) {
      if (index === undefined) throw Error("fetchUTxOs needs an output index here")
      const row = await this.fetchUtxoRow(hash, index)
      return row && !row.is_spent ? [toMesh(row)] : []
    },
    async fetchUtxoRow(hash, index) {
      const rows = await k.call("utxo_info", { body: { _utxo_refs: [`${hash}#${index}`], _extended: true } })
      return rows.find(r => r.tx_hash === hash && Number(r.tx_index) === index) ?? null
    },
    async fetchInlineDatum(hash, index) {
      const row = await this.fetchUtxoRow(hash, index)
      return row?.inline_datum?.bytes ?? null
    },
    async fetchTip() {
      const [t] = await k.call("tip")
      return { slot: Number(t.abs_slot), height: Number(t.block_height), hash: t.hash, epoch: Number(t.epoch_no), timeMs: Number(t.block_time) * 1000 }
    },
    async fetchProtocolParameters(epoch) {
      const [e] = await k.call("epoch_params?_epoch_no=" + Number(epoch))
      if (!e) throw Error("Koios has no params for epoch " + epoch)
      return toProtocol(e)
    },
    async fetchNetworkMagic() {
      return Number((await k.ogmios("queryNetwork/genesisConfiguration", { era: "shelley" })).networkMagic)
    },
    async fetchTxInputs(hash) {
      const [tx] = await k.call("tx_info", { body: { _tx_hashes: [hash], _inputs: true } })
      if (!tx) throw Error("transaction not found: " + hash)
      return tx.inputs.map(i => ({ txHash: i.tx_hash, outputIndex: Number(i.tx_index) }))
    },
    /** IEvaluator over Koios' Ogmios: every input must be on chain. */
    async evaluateTx(cbor) {
      const r = await k.ogmios("evaluateTransaction", { transaction: { cbor } })
      return r.map(x => ({ tag: String(x.validator.purpose).toUpperCase(), index: Number(x.validator.index), budget: { mem: Number(x.budget.memory), steps: Number(x.budget.cpu) } }))
    },
    async submitTx(cbor) {
      const r = await k.call("submittx", { body: Buffer.from(cbor, "hex"), raw: true })
      return typeof r === "string" ? r.replace(/"/g, "") : r
    },
  }
}

// ---------------------------------------------------------------- Transaction checks

const hexOf = x => (typeof x === "string" ? x : String(x)).toLowerCase()

/** A plain summary of a transaction's CBOR, decoded independently of the builder. */
export function summarizeTx(cborHex) {
  const tx = deserializeTx(cborHex).toCore()
  const b = tx.body, w = tx.witness ?? {}
  const value = v => {
    const out = { lovelace: String(v.coins) }
    for (const [unit, q] of v.assets ?? new Map()) out[hexOf(unit)] = String(q)
    return out
  }
  const ref = i => `${i.txId}#${i.index}`
  const datumHex = o => o.datum ? (o.datum.cbor ? hexOf(o.datum.cbor) : "<datum without cbor>") : null
  return {
    txHash: resolveTxHash(cborHex),
    fee: String(b.fee),
    inputs: (b.inputs ?? []).map(ref),
    referenceInputs: (b.referenceInputs ?? []).map(ref),
    collateral: (b.collaterals ?? []).map(ref),
    collateralReturn: b.collateralReturn ? { address: String(b.collateralReturn.address), value: value(b.collateralReturn.value) } : null,
    outputs: (b.outputs ?? []).map(o => ({ address: String(o.address), value: value(o.value), datumHex: datumHex(o), datumHash: o.datumHash ?? null, scriptRef: !!o.scriptReference })),
    mint: b.mint && b.mint.size ? [...b.mint].map(([u, q]) => [hexOf(u), String(q)]) : [],
    certificates: (b.certificates ?? []).length,
    withdrawals: b.withdrawals ? b.withdrawals.size : 0,
    votingProcedures: (b.votingProcedures ?? []).length,
    proposalProcedures: (b.proposalProcedures ?? []).length,
    donation: b.donation ? String(b.donation) : null,
    treasury: b.treasuryValue ? String(b.treasuryValue) : null,
    requiredSigners: (b.requiredExtraSignatures ?? []).map(hexOf),
    networkId: b.networkId ?? null,
    validity: { invalidBefore: b.validityInterval?.invalidBefore ?? null, invalidHereafter: b.validityInterval?.invalidHereafter ?? null },
    scriptHashes: scriptHashesOf(cborHex),
    redeemers: (w.redeemers ?? []).map(r => ({ purpose: r.purpose, index: r.index, mem: String(r.executionUnits.memory), steps: String(r.executionUnits.steps) })),
    vkeys: (w.signatures ? w.signatures.size : 0),
  }
}

/** Hashes of every script in the witness set, by kind. */
function scriptHashesOf(cborHex) {
  const ws = deserializeTx(cborHex).witnessSet()
  const out = []
  for (const [kind, list] of [["native", ws.nativeScripts()], ["V1", ws.plutusV1Scripts()], ["V2", ws.plutusV2Scripts()], ["V3", ws.plutusV3Scripts()]]) {
    for (const s of list?.values?.() ?? list ?? []) out.push({ kind, hash: hexOf(s.hash()) })
  }
  return out
}

/**
 * Every check on the built transaction, against what the step must do.
 * ctx: { step, settingsRef, settingsAddress, settingsValue, settingsPolicy,
 *        adminAddress, adminKeyHash, adminInputs (refs at the admin address),
 *        oldState, newState, expectedValidity }
 * Returns problems; empty means it may be signed.
 */
export function checkTx(s, ctx) {
  const p = []
  if (!(BigInt(s.fee) < MAX_FEE)) p.push(`fee ${s.fee} is not under ${MAX_FEE} lovelace`)
  if (s.networkId !== null && s.networkId !== 0) p.push("network id is not testnet")
  if (!s.inputs.includes(ctx.settingsRef)) p.push("the Settings UTxO is not spent")
  for (const r of s.inputs) if (r !== ctx.settingsRef && !ctx.adminInputs.includes(r)) p.push(`input ${r} is neither Settings nor the admin key's`)
  for (const r of s.collateral) if (!ctx.adminInputs.includes(r)) p.push(`collateral ${r} is not the admin key's`)
  if (s.collateralReturn && s.collateralReturn.address !== ctx.adminAddress) p.push("collateral return does not go to the admin key")
  if (s.collateralReturn && Object.keys(s.collateralReturn.value).length !== 1) p.push("collateral return carries tokens")
  if (s.referenceInputs.length) p.push("reference inputs present")
  if (s.mint.length) p.push("mint present")
  if (s.certificates) p.push("certificate present")
  if (s.withdrawals) p.push("withdrawal present")
  if (s.votingProcedures || s.proposalProcedures || s.donation || s.treasury) p.push("governance content present")
  if (JSON.stringify(s.requiredSigners) !== JSON.stringify([ctx.adminKeyHash])) p.push("required signers are not exactly the admin key")
  if (s.scriptHashes.length !== 1 || s.scriptHashes[0].kind !== "V3" || s.scriptHashes[0].hash !== ctx.settingsPolicy) p.push("scripts other than the Settings validator present: " + JSON.stringify(s.scriptHashes))
  const settingsIx = ledgerOrder(s.inputs).indexOf(ctx.settingsRef)
  if (s.redeemers.length !== 1 || s.redeemers[0].purpose !== "spend" || s.redeemers[0].index !== settingsIx) p.push("redeemers are not exactly one spend of the Settings input")
  const atSettings = s.outputs.filter(o => o.address === ctx.settingsAddress)
  if (atSettings.length !== 1) p.push(`expected one output at the Settings address, found ${atSettings.length}`)
  else {
    const o = atSettings[0]
    if (JSON.stringify(sortObj(o.value)) !== JSON.stringify(sortObj(ctx.settingsValue))) p.push("the Settings output value changed")
    if (o.scriptRef || o.datumHash && !o.datumHex) p.push("the Settings output has a script or a datum hash")
    if (o.datumHex !== encodeSettingsDatum(ctx.newState)) p.push("the Settings output datum is not the planned one")
    else {
      let decoded
      try { decoded = decodeSettingsDatum(o.datumHex) } catch (e) { p.push("new datum does not decode: " + e.message) }
      if (decoded) p.push(...checkNewDatum(ctx.step, ctx.oldState, decoded))
    }
  }
  for (const o of s.outputs) {
    if (o.address === ctx.settingsAddress) continue
    if (o.address !== ctx.adminAddress) p.push(`output to ${o.address}: change must go to the admin key only`)
    else if (Object.keys(o.value).length !== 1 || o.datumHex || o.datumHash || o.scriptRef) p.push("change output carries tokens, a datum or a script")
  }
  const v = s.validity, e = ctx.expectedValidity
  if (e) {
    if (String(v.invalidBefore) !== String(e.invalidBefore)) p.push(`validity start ${v.invalidBefore} is not ${e.invalidBefore}`)
    if (String(v.invalidHereafter ?? null) !== String(e.invalidHereafter ?? null)) p.push(`validity end ${v.invalidHereafter} is not ${e.invalidHereafter}`)
  }
  return p
}
/** Inputs in ledger order (tx id, then numeric index): the order redeemer indexes count in. */
export const ledgerOrder = refs => [...refs].sort((a, b) => {
  const [ha, ia] = a.split("#"), [hb, ib] = b.split("#")
  return ha < hb ? -1 : ha > hb ? 1 : Number(ia) - Number(ib)
})
const sortObj = o => Object.fromEntries(Object.keys(o).sort().map(k => [k, String(o[k])]))

// ---------------------------------------------------------------- Run

const PREPROD_ZERO_MS = 1_655_769_600_000, PREPROD_ZERO_SLOT = 86_400
/** Preprod slot of a POSIX ms (rounded down), and back. */
export const slotOf = ms => Math.floor((ms - PREPROD_ZERO_MS) / 1000) + PREPROD_ZERO_SLOT
export const timeOfSlot = slot => (slot - PREPROD_ZERO_SLOT) * 1000 + PREPROD_ZERO_MS

/** Pure ADA, no datum, no script: the only admin UTxOs the build may spend. */
const plainAda = u => u.output.amount.length === 1 && !u.output.plutusData && !u.output.dataHash && !u.output.scriptRef

export async function run({ manifestPath, keysDir, step, dryRun, submit, provider = koiosProvider(), evaluator = "offline", now }) {
  if (!STEPS.includes(step)) throw Error("--step must be propose or apply")
  if (dryRun && submit) throw Error("--dry-run never signs, so it cannot --submit")
  const m = loadManifest(manifestPath)
  const addrs = readAddresses(keysDir)
  const checks = []
  const ok = (name, problems) => { checks.push({ check: name, pass: problems.length === 0, ...(problems.length ? { problems } : {}) }); if (problems.length) throw Error(name + ": " + problems.join("; ")) }

  // Network.
  const magic = await provider.fetchNetworkMagic()
  ok("network magic is 1", magic === PREPROD_MAGIC ? [] : [`magic ${magic}`])

  // Settings script, from the launch's seed and the admin key.
  const derived = deriveSettings(m, await provider.fetchTxInputs(m.settingsLaunchTx))
  const authKeyHash = derived.params.proposeAuth.hash
  ok("Settings params reproduce the manifest policy and address", [])
  const unit = m.settings.policy + m.settings.name

  // Settings UTxO.
  const holders = (await provider.fetchAddressUTxOs(m.settings.address)).filter(u => u.output.amount.some(a => a.unit === unit))
  ok("exactly one UTxO holds the Settings NFT at the Settings address", holders.length === 1 ? [] : [`found ${holders.length}`])
  const settingsUtxo = holders[0]
  const settingsRef = `${settingsUtxo.input.txHash}#${settingsUtxo.input.outputIndex}`
  ok("the Settings UTxO holds exactly one NFT, ADA otherwise, and an inline datum", (() => {
    const q = settingsUtxo.output.amount
    const pr = []
    if (q.find(a => a.unit === unit)?.quantity !== "1") pr.push("NFT quantity is not 1")
    if (q.length !== 2) pr.push("other tokens present")
    if (!settingsUtxo.output.plutusData) pr.push("no inline datum")
    if (settingsUtxo.output.scriptRef) pr.push("reference script present")
    return pr
  })())
  const oldState = decodeSettingsDatum(settingsUtxo.output.plutusData)
  ok("current params equal the expected ones apart from the pause flag", checkCurrentParams(oldState.current))

  // Admin key.
  const admin = await openAdminWallet(keysDir)
  ok("the key from the mnemonic is the Settings auth key and the addresses.json key", checkAdminKey({ derivedAddress: admin.address, addressesBootstrap: addrs.bootstrap, authKeyHash }))
  ok("the admin address is the manifest bootstrap address", admin.address === m.bootstrapAddress ? [] : ["differs"])

  // Chain time and params.
  const tip = await provider.fetchTip()
  const { params, costModels } = await provider.fetchProtocolParameters(tip.epoch)
  const chainNow = now ?? tip.timeMs

  // Plan.
  let parts, timing = null, newState, expectedValidity
  const datum = { current: paramsData(oldState.current), next: oldState.pending ? paramsData(oldState.pending.params) : null, nextApply: oldState.pending?.applyAfter ?? null }
  const auth = { kind: "key", hash: authKeyHash }
  if (step === "propose") {
    // Start on a slot boundary, so the bounds the validator sees are exact.
    const validFrom = timeOfSlot(slotOf(chainNow))
    timing = proposalTiming({ validFrom, applyDelay: derived.params.applyDelay, ttlMs: PROPOSE_TTL_MS })
    newState = plannedDatum("propose", oldState, { applyAfter: timing.nextApply })
    parts = proposeParts({ script: derived.script, settingsUtxo, datum, newValue: paramsData(newState.pending.params), validFrom, proposeAuth: auth, applyDelay: derived.params.applyDelay, ttlMs: PROPOSE_TTL_MS })
    expectedValidity = { invalidBefore: slotOf(validFrom), invalidHereafter: slotOf(timing.untilMs) }
  } else {
    newState = plannedDatum("apply", oldState)
    const earliest = oldState.pending.applyAfter
    if (chainNow < earliest) throw Error(`too early to apply: the chain time is ${new Date(chainNow).toISOString()}, the earliest apply time is ${new Date(earliest).toISOString()} (${earliest})`)
    // A slot that starts at or after next_apply and not after the chain's now.
    const validFrom = timeOfSlot(slotOf(chainNow))
    if (validFrom < earliest) throw Error(`too early to apply: earliest ${new Date(earliest).toISOString()}`)
    parts = applyParts({ script: derived.script, settingsUtxo, datum, validFrom, applyAuth: auth })
    expectedValidity = { invalidBefore: slotOf(validFrom), invalidHereafter: null }
  }

  // Build, paying from plain-ADA admin UTxOs only.
  const adminUtxos = (await provider.fetchAddressUTxOs(admin.address)).filter(plainAda)
  if (!adminUtxos.length) throw Error("the admin key holds no plain ADA UTxO to pay with")
  const builderEvaluator = evaluator === "koios" ? provider : undefined
  const builder = new TxBuilder({ network: "preprod", params, costModels, ...(builderEvaluator ? { evaluator: builderEvaluator } : {}) })
  const built = await builder.build(parts, { payer: { changeAddress: admin.address, utxos: adminUtxos } })
  const summary = summarizeTx(built.tx)
  if (summary.txHash !== built.txHash) throw Error("decoded body hash differs from the builder's")

  // Cross-check the budgets with the chain's own evaluator (Koios Ogmios).
  let chainEvaluation = null
  try {
    chainEvaluation = await provider.evaluateTx(built.tx)
    const r = summary.redeemers[0], c = chainEvaluation[0]
    ok("Koios Ogmios evaluates the transaction within its budget", chainEvaluation.length === 1 && c.tag === "SPEND" && BigInt(c.budget.mem) <= BigInt(r.mem) && BigInt(c.budget.steps) <= BigInt(r.steps) ? [] : ["chain evaluation " + JSON.stringify(chainEvaluation) + " vs " + JSON.stringify(summary.redeemers)])
  } catch (e) {
    if (/Koios Ogmios evaluates/.test(e.message)) throw e
    ok("Koios Ogmios evaluates the transaction", ["evaluation failed: " + e.message])
  }

  const adminInputs = adminUtxos.map(u => `${u.input.txHash}#${u.input.outputIndex}`)
  const settingsValue = Object.fromEntries(settingsUtxo.output.amount.map(a => [a.unit, a.quantity]))
  ok("transaction checks (fee, inputs, outputs, datum, scripts, signers, validity)", checkTx(summary, {
    step, settingsRef, settingsAddress: m.settings.address, settingsValue, settingsPolicy: m.settings.policy,
    adminAddress: admin.address, adminKeyHash: authKeyHash, adminInputs, oldState, newState, expectedValidity,
  }))

  const report = {
    tool: "pause-settings", step, release: m.id, dryRun: !!dryRun, network: "preprod", magic,
    tip, chainTimeIso: new Date(chainNow).toISOString(),
    settings: { policy: m.settings.policy, address: m.settings.address, utxo: settingsRef, seed: derived.params.seedUtxo, authKeyHash, applyDelayMs: derived.params.applyDelay },
    admin: { address: admin.address, keyHash: admin.keyHash, matchesAuthKey: admin.keyHash === authKeyHash, matchesAddressesJson: admin.address === addrs.bootstrap },
    oldDatum: { cbor: settingsUtxo.output.plutusData, decoded: oldState },
    newDatum: { cbor: encodeSettingsDatum(newState), decoded: newState },
    ...(timing ? { proposal: { validUntilMs: timing.untilMs, earliestApplyMs: timing.nextApply, earliestApplyIso: new Date(timing.nextApply).toISOString() } } : {}),
    tx: { ...summary, unsignedCborHex: built.tx }, chainEvaluation, checks,
  }
  if (dryRun) return report

  // Sign: only these bytes, only with the admin key.
  const signed = await admin.signTx(built.tx)
  if (resolveTxHash(signed) !== built.txHash) throw Error("signing changed the body hash")
  const witnesses = (await signedKeyHashes(signed)).sort()
  if (JSON.stringify(witnesses) !== JSON.stringify([authKeyHash])) throw Error("witnesses are not exactly the admin key")
  report.signedCborHex = signed
  report.witnesses = witnesses
  if (submit) report.submitted = { txHash: await provider.submitTx(signed), note: "a submit response is not confirmation: check the Settings UTxO at depth >= 3" }
  return report
}

// ---------------------------------------------------------------- CLI

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/pause-settings.mjs")
if (isMain) {
  const argv = process.argv.slice(2)
  const arg = n => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined }
  const flag = n => argv.includes(n)
  try {
    const known = new Set(["--manifest", "--keys", "--step", "--out", "--dry-run", "--submit", "--evaluator"])
    for (const a of argv) if (a.startsWith("--") && !known.has(a)) throw Error("unknown option " + a)
    const out = arg("--out"), manifestPath = arg("--manifest"), keysDir = arg("--keys"), step = arg("--step")
    if (!out || !manifestPath || !keysDir || !step) throw Error("usage: --manifest <path> --keys <dir> --step propose|apply --out <new file> [--dry-run] [--submit] [--evaluator offline|koios]")
    const evaluator = arg("--evaluator") ?? "offline"
    if (!["offline", "koios"].includes(evaluator)) throw Error("--evaluator must be offline or koios")
    // Refuse an existing --out before touching the chain or the key.
    try { statSync(out); throw Error("--out exists: " + out) } catch (e) { if (e.code !== "ENOENT") throw e }
    const r = await run({ manifestPath, keysDir, step, dryRun: flag("--dry-run"), submit: flag("--submit"), evaluator })
    writeFileSync(out, JSON.stringify(r, null, 1) + "\n", { flag: "wx", mode: 0o600 })
    const { unsignedCborHex, ...tx } = r.tx
    console.log(JSON.stringify({ out, ...r, tx, signedCborHex: r.signedCborHex ? "(in --out)" : undefined }, null, 1))
  } catch (e) {
    console.error("REFUSED " + (e?.message ?? e))
    process.exit(1)
  }
}
