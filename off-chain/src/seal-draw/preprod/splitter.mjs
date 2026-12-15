// SealDraw Preprod S0 splitter, dry run only. It turns ONE owner transfer,
// whatever its size, into the exact funding outputs setup and the worker
// accept, and writes an UNSIGNED, independently reviewed transaction. It never
// signs or submits.
//
//   node --import tsx src/seal-draw/preprod/splitter.mjs split --env-file <provider.env> --keys <dir>
//        --transfer-tx <hash> --authorized-lovelace <n> --carrier-address <addr>
//        [--with-worker] [--recovery-address <addr> --approve-recovery <same addr>] --out <new dir>
//   node --import tsx src/seal-draw/preprod/splitter.mjs recover --env-file <provider.env> --keys <dir>
//        --s0 <dir>/S0-split.unsigned.json --carrier-address <addr>
//        --recovery-address <addr> --approve-recovery <same addr> --out <new dir>
//
// Roles (all distinct payment keys; addresses.json in the keys directory):
//   intake     receives the owner's one transfer; signs S0 and nothing else
//   bootstrap  receives the factory and Settings seeds (setup S1-S3)
//   worker     optionally receives its exact 75 tADA seed and 5 tADA collateral
//   carrier    holds the draw reference script; never an input here
//   recovery   owner-approved address for the surplus; typed twice, never
//              inferred from who sent the transfer
//
// S0 spends exactly the one intake output and pays, in this order:
//   #0 factory seed (min(95, authorized - 5 - worker - fee cap) tADA, at least 90) -> bootstrap
//   #1 Settings seed 5 tADA                                                         -> bootstrap
//   #2 worker seed 75 tADA, #3 worker collateral 5 tADA (with --with-worker)        -> worker
//   then one plain ADA-only change output: the surplus, to the approved recovery
//   address, or else back to the intake key, where nothing else ever spends it.
// Principal plus the actual fee never exceeds the authorization; the fee never
// exceeds S0_FEE_CAP. Setup then runs unchanged with `--funding-tx <S0 hash>`,
// and the worker with SD_WORKER_SEED_REF=<S0>#2, SD_WORKER_COLLATERAL_REF=<S0>#3.
// See docs/seal-draw-s0-splitter.md.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { TxBuilder, output, spend, deserializeAddress } from "@meshsdk/core"
import { openProvider, checkIdentity, ownerOnly } from "./connect.mjs"
import { assertFreshFunding } from "../chain/manifest.mjs"
import { parseBody } from "./checks.mjs"
import { BOOTSTRAP_BUDGET, MAX_TX_BYTES, WITNESS_ALLOWANCE, fundingDepth, pickSeeds } from "./setup.mjs"

export const S0_FEE_CAP = 500_000n
export const SETTINGS_SEED = 5_000_000n
export const FACTORY_SEED_MAX = BOOTSTRAP_BUDGET - SETTINGS_SEED
/** Keeps the setup's 20 tADA operator reserve (95 leaves 27.77 tADA; see setup estimate). */
export const FACTORY_SEED_MIN = 90_000_000n
export const WORKER_SEED = 75_000_000n
export const WORKER_COLLATERAL = 5_000_000n
const HASH = /^[0-9a-f]{64}$/
const lovelaceOf = (amount) => BigInt(amount.find((a) => a.unit === "lovelace")?.quantity ?? 0)

/** A Preprod address with a key payment credential: its payment key hash. */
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
export function checkRoles({ intake, bootstrap, worker, carrier, recovery, recoveryApproval }) {
  const roles = [["intake", intake], ["bootstrap", bootstrap], ["carrier", carrier]]
  if (worker !== undefined) roles.push(["worker", worker])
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
export function planSplit({ transferLovelace, authorizedLovelace, withWorker = false }) {
  const transfer = BigInt(transferLovelace), authorized = BigInt(authorizedLovelace)
  const workerTotal = withWorker ? WORKER_SEED + WORKER_COLLATERAL : 0n
  const room = authorized - SETTINGS_SEED - workerTotal - S0_FEE_CAP
  const factorySeed = room < FACTORY_SEED_MAX ? room : FACTORY_SEED_MAX
  if (factorySeed < FACTORY_SEED_MIN) throw Error(`authorization ${authorized} is too small: needs ${FACTORY_SEED_MIN + SETTINGS_SEED + workerTotal + S0_FEE_CAP} for this plan`)
  const principal = factorySeed + SETTINGS_SEED + workerTotal
  if (transfer < principal + S0_FEE_CAP) throw Error(`transfer ${transfer} is below the plan's ${principal} plus the ${S0_FEE_CAP} fee cap`)
  return { transfer, authorized, factorySeed, settingsSeed: SETTINGS_SEED, worker: withWorker ? { seed: WORKER_SEED, collateral: WORKER_COLLATERAL } : null, principal, feeCap: S0_FEE_CAP }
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

const planned = (plan, a) => [
  { address: a.bootstrap, lovelace: plan.factorySeed, role: "factory seed" },
  { address: a.bootstrap, lovelace: plan.settingsSeed, role: "Settings seed" },
  ...(plan.worker ? [{ address: a.worker, lovelace: plan.worker.seed, role: "worker seed" }, { address: a.worker, lovelace: plan.worker.collateral, role: "worker collateral" }] : []),
]

/**
 * Independent review of the S0 bytes (decoded from CBOR, not the builder's
 * report): only the transfer is spent; the planned outputs come first, exactly;
 * at most one more, plain ADA-only surplus output to the change address; no
 * scripts, datums, mint, collateral, signers, withdrawals or certificates; fee
 * within the cap and principal plus fee within the authorization; and the
 * outputs pass setup's own pickSeeds and the worker's exact amounts.
 */
export function reviewSplit(cborHex, { plan, addrs, transferRef, changeAddress }) {
  const problems = []
  const fail = (m) => problems.push(m)
  let body
  try { body = parseBody(cborHex) } catch (e) { return { body: null, problems: ["bytes do not decode: " + e.message] } }
  if (JSON.stringify(body.inputs) !== JSON.stringify([transferRef])) fail("S0 must spend exactly the transfer output " + transferRef)
  if (body.collateral.length || body.totalCollateral || body.collateralReturn) fail("S0 has collateral")
  if (Object.keys(body.mint).length || body.withdrawals || body.certificates || body.requiredSigners.length) fail("S0 has mint, withdrawals, certificates or required signers")
  const want = planned(plan, addrs)
  want.forEach((w, i) => {
    const o = body.outputs[i]
    if (!o || o.address !== w.address || o.value.lovelace !== String(w.lovelace) || Object.keys(o.value).length !== 1) fail(`output ${i} is not the ${w.role}`)
  })
  for (const o of body.outputs) if (o.datumHex || o.datumHash || o.scriptHash) fail(`output ${o.index} carries a datum or script`)
  const extra = body.outputs.slice(want.length)
  const fee = BigInt(body.fee)
  const surplus = plan.transfer - plan.principal - fee
  if (extra.length > 1) fail("S0 has more than one surplus output")
  if (extra.length === 1 && (extra[0].address !== changeAddress || Object.keys(extra[0].value).length !== 1 || BigInt(extra[0].value.lovelace) !== surplus)) fail("the surplus output is not the exact plain change to " + changeAddress)
  if (extra.length === 0 && surplus !== 0n) fail("S0 drops " + surplus + " lovelace of surplus")
  if (fee <= 0n || fee > plan.feeCap) fail(`fee ${fee} is outside (0, ${plan.feeCap}]`)
  if (plan.principal + fee > plan.authorized) fail(`principal plus fee ${plan.principal + fee} exceeds the authorization ${plan.authorized}`)
  if (cborHex.length / 2 + WITNESS_ALLOWANCE > MAX_TX_BYTES) fail("S0 exceeds the transaction size limit")
  // Setup and the worker accept these outputs exactly as they are.
  const asChain = { outputs: body.outputs.map((o) => ({ output_index: o.index, address: o.address, collateral: false, consumed_by_tx: null, amount: Object.entries(o.value).map(([unit, quantity]) => ({ unit, quantity })), inline_datum: null, data_hash: null, reference_script_hash: null })) }
  try {
    const s = pickSeeds(asChain, addrs.bootstrap)
    if (s.factoryIndex !== 0 || s.settingsIndex !== 1) fail("setup would assign the seeds differently")
  } catch (e) { fail("setup would refuse S0: " + e.message) }
  if (plan.worker && (body.outputs[2]?.value.lovelace !== "75000000" || body.outputs[3]?.value.lovelace !== "5000000")) fail("worker funding amounts differ from the worker's exact 75 + 5 tADA")
  if (changeAddress === addrs.bootstrap || changeAddress === addrs.worker || changeAddress === addrs.carrier) fail("surplus must not go to a SealDraw role")
  return { body, problems, fee, surplus }
}

/** Builds and reviews S0. `transfer` is the intake UTxO in Mesh shape; `newBuilder()` a TxBuilder. */
export async function buildSplit({ transfer, addrs, carrierAddress, recoveryAddress, recoveryApproval, authorizedLovelace, withWorker = false, newBuilder }) {
  checkRoles({ ...addrs, worker: withWorker ? addrs.worker : undefined, carrier: carrierAddress, recovery: recoveryAddress, recoveryApproval })
  if (transfer.output.address !== addrs.intake) throw Error("the transfer output is not at the intake key")
  if (transfer.output.amount.length !== 1 || transfer.output.amount[0].unit !== "lovelace") throw Error("the transfer output is not ADA-only")
  const plan = planSplit({ transferLovelace: lovelaceOf(transfer.output.amount), authorizedLovelace, withWorker })
  const roles = { ...addrs, carrier: carrierAddress }
  const changeAddress = recoveryAddress ?? addrs.intake
  const parts = [spend.pubKey({ utxo: transfer }), ...planned(plan, roles).map((w) => output({ address: w.address, value: { lovelace: w.lovelace } }))]
  const built = await newBuilder().build(parts, { payer: { changeAddress, utxos: [transfer] } })
  const transferRef = `${transfer.input.txHash}#${transfer.input.outputIndex}`
  const { body, problems, fee, surplus } = reviewSplit(built.tx, { plan, addrs: roles, transferRef, changeAddress })
  if (problems.length) throw Error("S0 refused: " + problems.join("; "))
  const n = planned(plan, roles).length
  const changeRef = body.outputs.length > n ? `${body.txHash}#${n}` : null
  return {
    step: "S0-split", txHash: body.txHash, unsignedCborHex: built.tx, bytesWithOneWitness: built.tx.length / 2 + WITNESS_ALLOWANCE,
    signer: "intake", inputs: body.inputs, fee: String(fee),
    outputs: body.outputs.map((o, i) => ({ index: i, address: o.address, lovelace: o.value.lovelace, role: i < n ? planned(plan, roles)[i].role : (recoveryAddress ? "surplus to the approved recovery address" : "surplus, plain change kept at the intake key") })),
    plan: { transfer: String(plan.transfer), authorized: String(plan.authorized), principal: String(plan.principal), fee: String(fee), spentOfAuthorization: String(plan.principal + fee), surplus: String(surplus), feeCap: String(plan.feeCap) },
    next: {
      setup: `setup.mjs --funding-tx ${body.txHash} (after S0 is confirmed at depth >= 3)`,
      worker: plan.worker ? { SD_WORKER_SEED_REF: `${body.txHash}#2`, SD_WORKER_COLLATERAL_REF: `${body.txHash}#3`, SD_WORKER_ADDRESS: addrs.worker } : null,
      surplus: changeRef && !recoveryAddress ? { ref: changeRef, recover: "splitter.mjs recover, to an approved recovery address only" } : null,
    },
    changeRef, recoveryAddress: recoveryAddress ?? null, intakeAddress: addrs.intake, submitted: false,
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
    BigInt(body.outputs[0].value.lovelace) !== changeLovelace - fee || body.outputs[0].datumHex || body.outputs[0].scriptHash) fail("recovery must pay everything less the fee to the approved recovery address, in one plain output")
  return { body, problems, fee }
}

export async function buildRecovery({ s0, change, addrs, carrierAddress, recoveryAddress, recoveryApproval, newBuilder }) {
  checkRoles({ ...addrs, worker: addrs.worker, carrier: carrierAddress, recovery: recoveryAddress, recoveryApproval })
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
  return { step: "S0-recover", txHash: body.txHash, unsignedCborHex: built.tx, signer: "intake", inputs: body.inputs, fee: String(fee), outputs: [{ index: 0, address: recoveryAddress, lovelace: body.outputs[0].value.lovelace }], submitted: false }
}

// ---- CLI (read-only provider; writes unsigned files only) -------------------------------------

async function cli() {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  const verb = process.argv[2]
  const out = arg("--out")
  if (!["split", "recover"].includes(verb) || !out) throw Error("usage: splitter.mjs split|recover ... --out <new dir>")
  ownerOnly(arg("--keys"))
  const addrs = JSON.parse(readFileSync(resolve(arg("--keys"), "addresses.json"), "utf8"))
  if (addrs.network !== "preprod" || addrs.magic !== 1 || !addrs.intake) throw Error("keys are not Preprod keys with an intake address")
  const { provider, scrub } = openProvider(arg("--env-file"))
  try {
    const id = await checkIdentity(provider)
    const newBuilder = () => new TxBuilder({ network: "preprod", provider })
    let r
    if (verb === "split") {
      const h = arg("--transfer-tx")
      if (!HASH.test(h ?? "")) throw Error("--transfer-tx <64 hex> is required")
      assertFreshFunding(h)
      const depth = fundingDepth(await provider.get("txs/" + h), id.tip.height, "transfer")
      const t = pickTransfer(await provider.get(`txs/${h}/utxos`), addrs.intake)
      const [transfer] = await provider.fetchUTxOs(h, t.outputIndex)
      r = { identity: id.rows.map(([n, ok]) => ({ check: n, pass: ok })), tip: id.tip, transfer: { txHash: h, depth, ...t, lovelace: String(t.lovelace) },
        ...(await buildSplit({ transfer, addrs, carrierAddress: arg("--carrier-address"), recoveryAddress: arg("--recovery-address"), recoveryApproval: arg("--approve-recovery"), authorizedLovelace: BigInt(arg("--authorized-lovelace") ?? "x"), withWorker: process.argv.includes("--with-worker"), newBuilder })) }
    } else {
      const s0 = JSON.parse(readFileSync(arg("--s0"), "utf8"))
      const [h, ix] = String(s0.changeRef).split("#")
      fundingDepth(await provider.get("txs/" + h), id.tip.height, "S0")
      const [change] = await provider.fetchUTxOs(h, Number(ix))
      if (!change) throw Error("the S0 surplus is not unspent")
      r = await buildRecovery({ s0, change, addrs, carrierAddress: arg("--carrier-address"), recoveryAddress: arg("--recovery-address"), recoveryApproval: arg("--approve-recovery"), newBuilder })
    }
    mkdirSync(out, { recursive: false })
    writeFileSync(resolve(out, r.step + ".unsigned.json"), JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? String(v) : v), 1) + "\n", { flag: "wx", mode: 0o600 })
    console.log(JSON.stringify({ out, step: r.step, txHash: r.txHash, fee: r.fee, outputs: r.outputs, plan: r.plan ?? null, submitted: false }, null, 1))
  } catch (e) { throw Error(scrub(e?.message ?? e)) }
}

if (import.meta.url === `file://${process.argv[1]}`) cli().catch((e) => { console.error("REFUSED " + e.message); process.exit(1) })
