// SealDraw Preprod S0 splitter, dry run only. It turns ONE owner transfer,
// whatever its size, into the exact funding outputs setup and/or the worker
// accept, and writes an UNSIGNED, independently reviewed transaction. It never
// signs or submits (s0-sign.mjs signs offline, separately).
//
//   split (setup seeds, optionally the worker too):
//   node --import tsx src/seal-draw/preprod/splitter.mjs split --env-file <provider.env> --keys <dir>
//        --transfer-tx <hash> --authorized-lovelace <n> --carrier-address <addr>
//        [--with-worker --peer-worker-addresses <addr,...>]
//        [--recovery-address <addr> --approve-recovery <same addr>] --out <new dir>
//   worker (worker funding only; Settings, factory and carrier already exist):
//   node --import tsx src/seal-draw/preprod/splitter.mjs worker --env-file <provider.env> --keys <dir>
//        --transfer-tx <hash> --authorized-lovelace <n> --carrier-address <addr>
//        --peer-worker-addresses <addr,...> [--recovery-address <addr> --approve-recovery <same addr>] --out <new dir>
//   worker-all (opt-in: the whole exactly-authorized transfer to the worker, no amount ceiling):
//   node --import tsx src/seal-draw/preprod/splitter.mjs worker-all --env-file <provider.env> --keys <dir>
//        --transfer-tx <hash> --authorized-lovelace <exact transfer> --carrier-address <addr>
//        --peer-worker-addresses <addr,...> --approve-all-to-worker <worker addr> --out <new dir>
//   recover (the surplus kept at the intake key):
//   node --import tsx src/seal-draw/preprod/splitter.mjs recover --env-file <provider.env> --keys <dir>
//        --s0 <dir>/S0-*.unsigned.json --carrier-address <addr>
//        --recovery-address <addr> --approve-recovery <same addr> --out <new dir>
//
// Roles (all distinct payment keys; addresses.json in the keys directory):
//   intake     receives the owner's one transfer; signs S0 and nothing else
//   bootstrap  receives the factory and Settings seeds (setup S1-S3); split mode only
//   worker     receives its exact 75 tADA seed and 5 tADA collateral
//   peers      other release workers on the host (never the same key as worker)
//   carrier    holds the draw reference script; never an input or output here
//   recovery   owner-approved address for the surplus; typed twice, never
//              inferred from who sent the transfer
//
// S0 spends exactly the one intake output and pays, in order:
//   split:  #0 factory seed min(95, authorized - 5 - worker - fee cap) tADA (>= 90)
//           #1 Settings seed 5 tADA                       -> bootstrap
//           #2 75 tADA, #3 5 tADA (with --with-worker)    -> worker
//   worker: #0 75 tADA, #1 5 tADA                         -> worker
//   then one plain ADA-only surplus output (at least MIN_SURPLUS): to the
//   approved recovery address, or else back to the intake key, where nothing
//   else ever spends it.
// Principal plus the actual fee never exceeds the authorization; the fee never
// exceeds S0_FEE_CAP. See docs/seal-draw-s0-splitter.md.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { TxBuilder, output, spend, deserializeAddress } from "@meshsdk/core"
import { openProvider, checkIdentity, ownerOnly } from "./connect.mjs"
import { assertFreshFunding } from "../chain/manifest.mjs"
import { parseBody } from "./checks.mjs"
import { BOOTSTRAP_BUDGET, MAX_TX_BYTES, WITNESS_ALLOWANCE, fundingDepth, pickSeeds } from "./setup.mjs"

export const S0_FEE_CAP = 500_000n
/** Room for the surplus output: above the ledger minimum of any ADA-only key-address output (~0.98 tADA at 4,310 lovelace/byte). */
export const MIN_SURPLUS = 1_000_000n
export const SETTINGS_SEED = 5_000_000n
export const FACTORY_SEED_MAX = BOOTSTRAP_BUDGET - SETTINGS_SEED
/** Keeps the setup's 20 tADA operator reserve (95 leaves 27.77 tADA; see setup estimate). */
export const FACTORY_SEED_MIN = 90_000_000n
export const WORKER_SEED = 75_000_000n
export const WORKER_COLLATERAL = 5_000_000n
export const MODES = Object.freeze(["split", "worker"])
const HASH = /^[0-9a-f]{64}$/
const lovelaceOf = (amount) => BigInt(amount.find((a) => a.unit === "lovelace")?.quantity ?? 0)

/** Smallest single transfer each mode accepts (no authorization above it is needed). */
export function minimumTransfer(mode = "split", withWorker = false) {
  const plan = planSplit({ transferLovelace: 10n ** 15n, authorizedLovelace: mode === "worker" ? WORKER_SEED + WORKER_COLLATERAL + S0_FEE_CAP : FACTORY_SEED_MAX + SETTINGS_SEED + (withWorker ? WORKER_SEED + WORKER_COLLATERAL : 0n) + S0_FEE_CAP, withWorker, mode })
  return plan.principal + S0_FEE_CAP + MIN_SURPLUS
}

/** A Preprod address with a key payment credential: its payment key hash. Mainnet and script addresses fail. */
export function keyOfPreprod(address, label) {
  if (typeof address !== "string" || !address.startsWith("addr_test1")) throw Error(label + " must be a Preprod address")
  const d = deserializeAddress(address)
  if (!d.pubKeyHash) throw Error(label + " must be a key address")
  return d.pubKeyHash
}

/**
 * Every role on its own payment key. The recovery address is the owner's
 * explicit choice, approved by typing it twice; it is never derived from a
 * transaction input, and it may not be any SealDraw role.
 */
export function checkRoles({ intake, bootstrap, worker, carrier, recovery, recoveryApproval, peers = [] }) {
  const roles = [["intake", intake], ["carrier", carrier]]
  if (bootstrap !== undefined) roles.push(["bootstrap", bootstrap])
  if (worker !== undefined) roles.push(["worker", worker])
  peers.forEach((p, i) => roles.push(["peer worker " + (i + 1), p]))
  if (recovery !== undefined || recoveryApproval !== undefined) {
    if (recovery !== recoveryApproval) throw Error("recovery address must be approved by repeating it exactly (--approve-recovery)")
    roles.push(["recovery", recovery])
  }
  const keys = roles.map(([n, a]) => [n, keyOfPreprod(a, n + " address")])
  for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++)
    if (keys[i][1] === keys[j][1]) throw Error(`${keys[i][0]} and ${keys[j][0]} must use different keys`)
  return Object.fromEntries(keys)
}

/** The amounts, before any transaction exists. Uses only authorized and available principal. */
export function planSplit({ transferLovelace, authorizedLovelace, withWorker = false, mode = "split" }) {
  if (!MODES.includes(mode)) throw Error("mode must be split or worker")
  const transfer = BigInt(transferLovelace), authorized = BigInt(authorizedLovelace)
  const worker = mode === "worker" || withWorker ? { seed: WORKER_SEED, collateral: WORKER_COLLATERAL } : null
  const workerTotal = worker ? WORKER_SEED + WORKER_COLLATERAL : 0n
  let factorySeed = 0n, settingsSeed = 0n
  if (mode === "split") {
    const room = authorized - SETTINGS_SEED - workerTotal - S0_FEE_CAP
    factorySeed = room < FACTORY_SEED_MAX ? room : FACTORY_SEED_MAX
    if (factorySeed < FACTORY_SEED_MIN) throw Error(`authorization ${authorized} is too small: needs ${FACTORY_SEED_MIN + SETTINGS_SEED + workerTotal + S0_FEE_CAP} for this plan`)
    settingsSeed = SETTINGS_SEED
  } else if (authorized < workerTotal + S0_FEE_CAP) throw Error(`authorization ${authorized} is too small: worker funding needs ${workerTotal + S0_FEE_CAP}`)
  const principal = factorySeed + settingsSeed + workerTotal
  const minimum = principal + S0_FEE_CAP + MIN_SURPLUS
  if (transfer < minimum) throw Error(`transfer ${transfer} is below the minimum ${minimum}: the plan's ${principal}, the ${S0_FEE_CAP} fee cap and a ${MIN_SURPLUS} surplus output`)
  return { mode, transfer, authorized, factorySeed, settingsSeed, worker, principal, feeCap: S0_FEE_CAP }
}

/** The one intake output of the owner's transfer (Blockfrost txs/<h>/utxos): ADA-only, unspent, exactly one. */
export function pickTransfer(utxos, intakeAddress) {
  const mine = (utxos?.outputs ?? []).filter((o) => !o.collateral && o.address === intakeAddress)
  if (mine.length !== 1) throw Error(`the transfer must pay exactly one output to the intake key (found ${mine.length})`)
  const o = mine[0]
  if (o.amount.length !== 1 || o.amount[0].unit !== "lovelace" || o.inline_datum || o.data_hash || o.reference_script_hash) throw Error("the intake output is not ADA-only")
  if (o.consumed_by_tx) throw Error("the intake output is already spent")
  return { outputIndex: o.output_index, lovelace: lovelaceOf(o.amount) }
}

export const planned = (plan, a) => [
  ...(plan.mode === "split" ? [{ address: a.bootstrap, lovelace: plan.factorySeed, role: "factory seed" }, { address: a.bootstrap, lovelace: plan.settingsSeed, role: "Settings seed" }] : []),
  ...(plan.worker ? [{ address: a.worker, lovelace: plan.worker.seed, role: "worker seed" }, { address: a.worker, lovelace: plan.worker.collateral, role: "worker collateral" }] : []),
]

/**
 * Independent review of the S0 bytes (decoded from CBOR, not the builder's
 * report): only the transfer is spent; the planned outputs come first, exactly;
 * then exactly one plain ADA-only surplus output to the change address; no
 * scripts, datums, mint, collateral, signers, withdrawals or certificates;
 * nothing to the carrier (or, in worker mode, the bootstrap key); fee within
 * the cap and principal plus fee within the authorization; and the outputs
 * pass setup's own pickSeeds (split mode) and the worker's exact amounts.
 */
export function reviewSplit(cborHex, { plan, addrs, transferRef, changeAddress }) {
  const problems = []
  const fail = (m) => problems.push(m)
  let body
  try { body = parseBody(cborHex) } catch (e) { return { body: null, problems: ["bytes do not decode: " + e.message] } }
  if (JSON.stringify(body.inputs) !== JSON.stringify([transferRef])) fail("S0 must spend exactly the transfer output " + transferRef)
  if (body.collateral.length || body.totalCollateral || body.collateralReturn) fail("S0 has collateral")
  if (Object.keys(body.mint).length || body.withdrawals || body.certificates || body.requiredSigners.length) fail("S0 has mint, withdrawals, certificates or required signers")
  if (body.invalidBefore !== null) fail("S0 has a lower validity bound")
  const want = planned(plan, addrs)
  want.forEach((w, i) => {
    const o = body.outputs[i]
    if (!o || o.address !== w.address || o.value.lovelace !== String(w.lovelace) || Object.keys(o.value).length !== 1) fail(`output ${i} is not the ${w.role}`)
  })
  for (const o of body.outputs) {
    if (o.datumHex || o.datumHash || o.scriptHash) fail(`output ${o.index} carries a datum or script`)
    if (!o.address.startsWith("addr_test1")) fail(`output ${o.index} is not a testnet address`)
    if (o.address === addrs.carrier) fail(`output ${o.index} pays the carrier`)
    if (plan.mode === "worker" && addrs.bootstrap && o.address === addrs.bootstrap) fail(`output ${o.index} pays the bootstrap key`)
  }
  const extra = body.outputs.slice(want.length)
  const fee = BigInt(body.fee)
  const surplus = plan.transfer - plan.principal - fee
  if (extra.length !== 1 || extra[0].address !== changeAddress || Object.keys(extra[0].value).length !== 1 || BigInt(extra[0].value.lovelace) !== surplus)
    fail("S0 must end with exactly one plain surplus output of " + surplus + " to " + changeAddress)
  if (fee <= 0n || fee > plan.feeCap) fail(`fee ${fee} is outside (0, ${plan.feeCap}]`)
  if (plan.principal + fee > plan.authorized) fail(`principal plus fee ${plan.principal + fee} exceeds the authorization ${plan.authorized}`)
  if (cborHex.length / 2 + WITNESS_ALLOWANCE > MAX_TX_BYTES) fail("S0 exceeds the transaction size limit")
  if (plan.mode === "split") {
    // Setup accepts these outputs exactly as they are.
    const asChain = { outputs: body.outputs.map((o) => ({ output_index: o.index, address: o.address, collateral: false, consumed_by_tx: null, amount: Object.entries(o.value).map(([unit, quantity]) => ({ unit, quantity })), inline_datum: null, data_hash: null, reference_script_hash: null })) }
    try {
      const s = pickSeeds(asChain, addrs.bootstrap)
      if (s.factoryIndex !== 0 || s.settingsIndex !== 1) fail("setup would assign the seeds differently")
    } catch (e) { fail("setup would refuse S0: " + e.message) }
  }
  if (plan.worker) {
    const i = plan.mode === "split" ? 2 : 0
    if (body.outputs[i]?.value.lovelace !== "75000000" || body.outputs[i + 1]?.value.lovelace !== "5000000" || body.outputs[i]?.address !== addrs.worker || body.outputs[i + 1]?.address !== addrs.worker)
      fail("worker funding differs from the worker's exact 75 + 5 tADA")
  }
  if ([addrs.bootstrap, addrs.worker, addrs.carrier].includes(changeAddress)) fail("surplus must not go to a SealDraw role")
  return { body, problems, fee, surplus }
}

/** Builds and reviews S0. `transfer` is the intake UTxO in Mesh shape; `newBuilder()` a TxBuilder. */
export async function buildSplit({ transfer, addrs, carrierAddress, recoveryAddress, recoveryApproval, authorizedLovelace, withWorker = false, mode = "split", peers = [], newBuilder }) {
  const worker = mode === "worker" || withWorker
  if (worker && !addrs.worker) throw Error("worker funding needs the worker address")
  if (mode === "split" && !addrs.bootstrap) throw Error("split needs the bootstrap address")
  checkRoles({ intake: addrs.intake, bootstrap: addrs.bootstrap, worker: worker ? addrs.worker : undefined, carrier: carrierAddress, recovery: recoveryAddress, recoveryApproval, peers: worker ? peers : [] })
  if (transfer.output.address !== addrs.intake) throw Error("the transfer output is not at the intake key")
  if (transfer.output.amount.length !== 1 || transfer.output.amount[0].unit !== "lovelace" || transfer.output.plutusData || transfer.output.dataHash || transfer.output.scriptRef) throw Error("the transfer output is not ADA-only")
  const plan = planSplit({ transferLovelace: lovelaceOf(transfer.output.amount), authorizedLovelace, withWorker, mode })
  const roles = { intake: addrs.intake, bootstrap: addrs.bootstrap, worker: worker ? addrs.worker : undefined, carrier: carrierAddress }
  const changeAddress = recoveryAddress ?? addrs.intake
  const outs = planned(plan, roles)
  const parts = [spend.pubKey({ utxo: transfer }), ...outs.map((w) => output({ address: w.address, value: { lovelace: w.lovelace } }))]
  const built = await newBuilder().build(parts, { payer: { changeAddress, utxos: [transfer] } })
  const transferRef = `${transfer.input.txHash}#${transfer.input.outputIndex}`
  const { body, problems, fee, surplus } = reviewSplit(built.tx, { plan, addrs: roles, transferRef, changeAddress })
  if (problems.length) throw Error("S0 refused: " + problems.join("; "))
  const n = outs.length
  const w = plan.mode === "split" ? 2 : 0
  return {
    step: "S0-split", mode, txHash: body.txHash, unsignedCborHex: built.tx, bytesWithOneWitness: built.tx.length / 2 + WITNESS_ALLOWANCE,
    signer: "intake", inputs: body.inputs, fee: String(fee),
    outputs: body.outputs.map((o, i) => ({ index: i, address: o.address, lovelace: o.value.lovelace, role: i < n ? outs[i].role : (recoveryAddress ? "surplus to the approved recovery address" : "surplus, plain change kept at the intake key") })),
    plan: { transfer: String(plan.transfer), authorized: String(plan.authorized), principal: String(plan.principal), fee: String(fee), spentOfAuthorization: String(plan.principal + fee), surplus: String(surplus), feeCap: String(plan.feeCap) },
    // Everything the offline signer needs to rebuild this review without a provider.
    review: { mode, withWorker: !!plan.worker, transfer: { ref: transferRef, address: addrs.intake, lovelace: String(plan.transfer) }, roles, changeAddress, peers: worker ? peers : [] },
    next: {
      setup: plan.mode === "split" ? `setup.mjs --funding-tx ${body.txHash} (after S0 is confirmed at depth >= 3)` : null,
      worker: plan.worker ? { SD_WORKER_SEED_REF: `${body.txHash}#${w}`, SD_WORKER_COLLATERAL_REF: `${body.txHash}#${w + 1}`, SD_WORKER_ADDRESS: addrs.worker } : null,
      surplus: !recoveryAddress ? { ref: `${body.txHash}#${n}`, recover: "splitter.mjs recover, to an approved recovery address only" } : null,
    },
    changeRef: `${body.txHash}#${n}`, recoveryAddress: recoveryAddress ?? null, intakeAddress: addrs.intake, submitted: false,
  }
}

/**
 * Recovery of the surplus kept at the intake key: spends only that one plain
 * change output recorded by S0 and pays all of it, less the fee, to the
 * owner-approved recovery address. It never spends a seed, worker output or
 * the carrier, and the intake key holds nothing else.
 */
export function reviewRecovery(cborHex, { changeRef, changeLovelace, recoveryAddress }) {
  const problems = []
  const fail = (m) => problems.push(m)
  const body = parseBody(cborHex)
  if (JSON.stringify(body.inputs) !== JSON.stringify([changeRef])) fail("recovery must spend exactly the S0 surplus " + changeRef)
  if (body.collateral.length || Object.keys(body.mint).length || body.withdrawals || body.certificates || body.requiredSigners.length) fail("recovery has collateral, mint, withdrawals, certificates or signers")
  const fee = BigInt(body.fee)
  if (fee <= 0n || fee > S0_FEE_CAP) fail("recovery fee outside the cap")
  if (body.outputs.length !== 1 || body.outputs[0].address !== recoveryAddress || Object.keys(body.outputs[0].value).length !== 1 ||
    BigInt(body.outputs[0].value.lovelace) !== BigInt(changeLovelace) - fee || body.outputs[0].datumHex || body.outputs[0].scriptHash) fail("recovery must pay everything less the fee to the approved recovery address, in one plain output")
  return { body, problems, fee }
}

export async function buildRecovery({ s0, change, addrs, carrierAddress, recoveryAddress, recoveryApproval, newBuilder }) {
  checkRoles({ intake: addrs.intake, bootstrap: addrs.bootstrap, worker: addrs.worker, carrier: carrierAddress, recovery: recoveryAddress, recoveryApproval })
  if (s0?.step !== "S0-split" || !s0.changeRef || s0.recoveryAddress) throw Error("S0 kept no surplus at the intake key")
  const ref = `${change.input.txHash}#${change.input.outputIndex}`
  if (ref !== s0.changeRef || change.input.txHash !== s0.txHash) throw Error("recovery may spend only the S0 surplus " + s0.changeRef)
  if (change.output.address !== addrs.intake || s0.intakeAddress !== addrs.intake) throw Error("the surplus is not at the intake key")
  if (change.output.amount.length !== 1 || change.output.amount[0].unit !== "lovelace" || change.output.plutusData || change.output.scriptRef) throw Error("the surplus is not plain ADA")
  const recorded = s0.outputs.find((o) => `${s0.txHash}#${o.index}` === ref)
  const lovelace = lovelaceOf(change.output.amount)
  if (!recorded || BigInt(recorded.lovelace) !== lovelace) throw Error("the surplus differs from the S0 record")
  // The payer's change is the single output: everything less the fee.
  const built = await newBuilder().build([spend.pubKey({ utxo: change })], { payer: { changeAddress: recoveryAddress, utxos: [change] } })
  const { body, problems, fee } = reviewRecovery(built.tx, { changeRef: ref, changeLovelace: lovelace, recoveryAddress })
  if (problems.length) throw Error("recovery refused: " + problems.join("; "))
  return { step: "S0-recover", txHash: body.txHash, unsignedCborHex: built.tx, signer: "intake", inputs: body.inputs, fee: String(fee), outputs: [{ index: 0, address: recoveryAddress, lovelace: body.outputs[0].value.lovelace }],
    changeRef: ref, changeLovelace: String(lovelace), recoveryAddress, intakeAddress: addrs.intake, submitted: false }
}

// ---- worker-all: the whole authorized transfer to the worker ---------------------------------
//
// Opt-in (verb `worker-all`, plus --approve-all-to-worker <worker address>).
// The transfer must equal the authorization exactly. There is no policy ceiling
// on the amount (the owner authorizes the exact amount sent, e.g. 2000 tADA
// today); the only upper bound is the ledger's total lovelace supply.
// S0 pays exactly two outputs, both to the worker:
//   #0 collateral 5 tADA
//   #1 operating seed = transfer - 5 tADA - actual fee (fee <= S0_FEE_CAP)
// No surplus, recovery or any other destination. The worker then runs with
// SD_WORKER_SEED_REF=<S0>#1, SD_WORKER_COLLATERAL_REF=<S0>#0 and
// SD_WORKER_SEED_LOVELACE=<seed>, which the runtime matches exactly.

export const WORKER_ALL_MIN = WORKER_COLLATERAL + WORKER_SEED + S0_FEE_CAP
/** Ledger bound only (total lovelace supply), the same value as runtime.mjs MAX_LOVELACE.
 *  Kept local so the offline signer does not load provider or service code. */
export const MAX_LOVELACE = 45_000_000_000_000_000n

export function planWorkerAll({ transferLovelace, authorizedLovelace }) {
  const transfer = BigInt(transferLovelace), authorized = BigInt(authorizedLovelace)
  if (authorized > MAX_LOVELACE) throw Error(`authorization ${authorized} exceeds the total lovelace supply`)
  if (authorized < WORKER_ALL_MIN) throw Error(`authorization ${authorized} is below the worker-all minimum ${WORKER_ALL_MIN}`)
  if (transfer > authorized) throw Error(`transfer ${transfer} exceeds the exact authorization ${authorized}: refused (nothing above it may go to the worker)`)
  if (transfer < authorized) throw Error(`transfer ${transfer} is below the exact authorization ${authorized}: authorize the exact amount received`)
  return { mode: "worker-all", transfer, authorized, collateral: WORKER_COLLATERAL, principal: transfer, feeCap: S0_FEE_CAP }
}

/** Independent byte-level review: one input, exactly two plain outputs to the worker, everything but the fee. */
export function reviewWorkerAll(cborHex, { plan, addrs, transferRef }) {
  const problems = []
  const fail = (m) => problems.push(m)
  let body
  try { body = parseBody(cborHex) } catch (e) { return { body: null, problems: ["bytes do not decode: " + e.message] } }
  if (plan?.mode !== "worker-all") fail("not a worker-all plan")
  if (JSON.stringify(body.inputs) !== JSON.stringify([transferRef])) fail("S0 must spend exactly the transfer output " + transferRef)
  if (body.collateral.length || body.totalCollateral || body.collateralReturn) fail("S0 has collateral")
  if (Object.keys(body.mint).length || body.withdrawals || body.certificates || body.requiredSigners.length) fail("S0 has mint, withdrawals, certificates or required signers")
  if (body.invalidBefore !== null) fail("S0 has a lower validity bound")
  if (!addrs.worker?.startsWith("addr_test1")) fail("worker is not a testnet address")
  if (body.outputs.length !== 2) fail("worker-all S0 must have exactly two outputs, both to the worker")
  for (const o of body.outputs) {
    if (o.address !== addrs.worker) fail(`output ${o.index} does not pay the worker`)
    if (Object.keys(o.value).length !== 1 || o.datumHex || o.datumHash || o.scriptHash) fail(`output ${o.index} is not plain ADA`)
  }
  const fee = BigInt(body.fee)
  const seed = plan.transfer - plan.collateral - fee
  if (fee <= 0n || fee > plan.feeCap) fail(`fee ${fee} is outside (0, ${plan.feeCap}]`)
  if (body.outputs[0]?.value.lovelace !== String(plan.collateral)) fail("output 0 is not the 5 tADA collateral")
  if (body.outputs[1]?.value.lovelace !== String(seed)) fail(`output 1 is not the whole remainder ${seed} as operating seed`)
  if (seed < WORKER_SEED || seed > MAX_LOVELACE) fail("operating seed outside the worker runtime's accepted range")
  if (plan.transfer !== plan.authorized || plan.authorized > MAX_LOVELACE) fail("transfer differs from the exact authorization")
  if (cborHex.length / 2 + WITNESS_ALLOWANCE > MAX_TX_BYTES) fail("S0 exceeds the transaction size limit")
  return { body, problems, fee, seed }
}

export async function buildWorkerAll({ transfer, addrs, carrierAddress, authorizedLovelace, approveAllToWorker, recoveryAddress, peers = [], newBuilder }) {
  if (recoveryAddress !== undefined) throw Error("worker-all has no other destination: no recovery address")
  if (!addrs.worker || approveAllToWorker !== addrs.worker) throw Error("worker-all needs --approve-all-to-worker <the worker address>, typed exactly")
  if (peers.length === 0) throw Error("worker-all needs the other release workers as peers")
  checkRoles({ intake: addrs.intake, bootstrap: addrs.bootstrap, worker: addrs.worker, carrier: carrierAddress, peers })
  if (transfer.output.address !== addrs.intake) throw Error("the transfer output is not at the intake key")
  if (transfer.output.amount.length !== 1 || transfer.output.amount[0].unit !== "lovelace" || transfer.output.plutusData || transfer.output.dataHash || transfer.output.scriptRef) throw Error("the transfer output is not ADA-only")
  const plan = planWorkerAll({ transferLovelace: lovelaceOf(transfer.output.amount), authorizedLovelace })
  // The collateral is explicit; the builder's change, to the worker, is the operating seed.
  const built = await newBuilder().build([spend.pubKey({ utxo: transfer }), output({ address: addrs.worker, value: { lovelace: plan.collateral } })], { payer: { changeAddress: addrs.worker, utxos: [transfer] } })
  const transferRef = `${transfer.input.txHash}#${transfer.input.outputIndex}`
  const roles = { intake: addrs.intake, bootstrap: addrs.bootstrap, worker: addrs.worker, carrier: carrierAddress }
  const { body, problems, fee, seed } = reviewWorkerAll(built.tx, { plan, addrs: roles, transferRef })
  if (problems.length) throw Error("S0 refused: " + problems.join("; "))
  return {
    step: "S0-split", mode: "worker-all", txHash: body.txHash, unsignedCborHex: built.tx, bytesWithOneWitness: built.tx.length / 2 + WITNESS_ALLOWANCE,
    signer: "intake", inputs: body.inputs, fee: String(fee),
    outputs: [{ index: 0, address: addrs.worker, lovelace: body.outputs[0].value.lovelace, role: "worker collateral" }, { index: 1, address: addrs.worker, lovelace: body.outputs[1].value.lovelace, role: "worker operating seed (all of the transfer less collateral and fee)" }],
    plan: { transfer: String(plan.transfer), authorized: String(plan.authorized), principal: String(plan.transfer - fee), fee: String(fee), spentOfAuthorization: String(plan.transfer), surplus: "0", feeCap: String(plan.feeCap) },
    review: { mode: "worker-all", transfer: { ref: transferRef, address: addrs.intake, lovelace: String(plan.transfer) }, roles, approveAllToWorker: addrs.worker, peers },
    next: { setup: null, worker: { SD_WORKER_SEED_REF: `${body.txHash}#1`, SD_WORKER_COLLATERAL_REF: `${body.txHash}#0`, SD_WORKER_SEED_LOVELACE: String(seed), SD_WORKER_ADDRESS: addrs.worker }, surplus: null },
    changeRef: null, recoveryAddress: null, intakeAddress: addrs.intake, submitted: false,
  }
}

// ---- CLI (read-only provider; writes unsigned files only) -------------------------------------

export const peerList = (s) => String(s ?? "").split(",").map((x) => x.trim()).filter(Boolean)

async function cli() {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  const verb = process.argv[2]
  const out = arg("--out")
  if (!["split", "worker", "worker-all", "recover"].includes(verb) || !out) throw Error("usage: splitter.mjs split|worker|worker-all|recover ... --out <new dir>")
  ownerOnly(arg("--keys"))
  const addrs = JSON.parse(readFileSync(resolve(arg("--keys"), "addresses.json"), "utf8"))
  if (addrs.network !== "preprod" || addrs.magic !== 1 || !addrs.intake) throw Error("keys are not Preprod keys with an intake address")
  const peers = peerList(arg("--peer-worker-addresses"))
  if ((verb === "worker" || verb === "worker-all" || process.argv.includes("--with-worker")) && peers.length === 0) throw Error("--peer-worker-addresses (the other release workers, e.g. the pilot worker) is required with worker funding")
  const { provider, scrub } = openProvider(arg("--env-file"))
  try {
    const id = await checkIdentity(provider)
    const newBuilder = () => new TxBuilder({ network: "preprod", provider })
    let r
    if (verb === "worker-all") {
      const h = arg("--transfer-tx")
      if (!HASH.test(h ?? "")) throw Error("--transfer-tx <64 hex> is required")
      assertFreshFunding(h)
      const depth = fundingDepth(await provider.get("txs/" + h), id.tip.height, "transfer")
      const t = pickTransfer(await provider.get(`txs/${h}/utxos`), addrs.intake)
      const [transfer] = await provider.fetchUTxOs(h, t.outputIndex)
      const authorized = arg("--authorized-lovelace")
      if (!/^[1-9][0-9]*$/.test(authorized ?? "")) throw Error("--authorized-lovelace <whole lovelace> is required")
      r = { identity: id.rows.map(([n, ok]) => ({ check: n, pass: ok })), tip: id.tip, transferDepth: depth,
        ...(await buildWorkerAll({ transfer, addrs, carrierAddress: arg("--carrier-address"), authorizedLovelace: BigInt(authorized), approveAllToWorker: arg("--approve-all-to-worker"), recoveryAddress: arg("--recovery-address"), peers, newBuilder })) }
    } else if (verb === "split" || verb === "worker") {
      const h = arg("--transfer-tx")
      if (!HASH.test(h ?? "")) throw Error("--transfer-tx <64 hex> is required")
      assertFreshFunding(h)
      const depth = fundingDepth(await provider.get("txs/" + h), id.tip.height, "transfer")
      const t = pickTransfer(await provider.get(`txs/${h}/utxos`), addrs.intake)
      const [transfer] = await provider.fetchUTxOs(h, t.outputIndex)
      const authorized = arg("--authorized-lovelace")
      if (!/^[1-9][0-9]*$/.test(authorized ?? "")) throw Error("--authorized-lovelace <whole lovelace> is required")
      r = { identity: id.rows.map(([n, ok]) => ({ check: n, pass: ok })), tip: id.tip, transferDepth: depth,
        ...(await buildSplit({ transfer, addrs, carrierAddress: arg("--carrier-address"), recoveryAddress: arg("--recovery-address"), recoveryApproval: arg("--approve-recovery"), authorizedLovelace: BigInt(authorized), withWorker: process.argv.includes("--with-worker"), mode: verb === "worker" ? "worker" : "split", peers, newBuilder })) }
    } else {
      const s0 = JSON.parse(readFileSync(arg("--s0"), "utf8"))
      const [h, ix] = String(s0.changeRef).split("#")
      fundingDepth(await provider.get("txs/" + h), id.tip.height, "S0")
      const [change] = await provider.fetchUTxOs(h, Number(ix))
      if (!change) throw Error("the S0 surplus is not unspent")
      r = await buildRecovery({ s0, change, addrs, carrierAddress: arg("--carrier-address"), recoveryAddress: arg("--recovery-address"), recoveryApproval: arg("--approve-recovery"), newBuilder })
    }
    mkdirSync(out, { recursive: false, mode: 0o700 })
    const name = r.step === "S0-split" ? `S0-${r.mode}.unsigned.json` : r.step + ".unsigned.json"
    writeFileSync(resolve(out, name), JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? String(v) : v), 1) + "\n", { flag: "wx", mode: 0o600 })
    console.log(JSON.stringify({ out, file: name, step: r.step, txHash: r.txHash, fee: r.fee, outputs: r.outputs, plan: r.plan ?? null, next: r.next ?? null, submitted: false }, null, 1))
  } catch (e) { throw Error(scrub(e?.message ?? e)) }
}

if (import.meta.url === `file://${process.argv[1]}`) cli().catch((e) => { console.error("REFUSED " + e.message); process.exit(1) })
