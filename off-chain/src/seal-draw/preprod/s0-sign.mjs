// Offline signer for one reviewed S0 record (splitter.mjs split|worker|recover)
// with the disposable INTAKE key. No provider, no network, never submits.
//
//   node --import tsx src/seal-draw/preprod/s0-sign.mjs --keys <dir> --record <S0-*.unsigned.json>
//        --carrier-address <addr> --authorized-lovelace <n> [--peer-worker-addresses <addr,...>]
//        [--approve-recovery <recovery addr>] --out <new file>
//
// Signs only when every check passes; otherwise nothing is signed:
//  1. Testnet only: addresses.json says preprod / magic 1, every address in the
//     record, the keys and the flags is addr_test1, the wallet is network 0.
//  2. The body is re-reviewed from its bytes against a plan rebuilt from the
//     keys directory and the re-typed flags (authorization, carrier, peers,
//     recovery approval), never from the record's own conclusions.
//  3. The only input is the exact permitted plain UTxO: the recorded intake
//     transfer (S0) or the recorded S0 surplus (recover), ADA-only, at the
//     intake key, with the recorded amount.
//  4. Durable guard: <keys>/s0-journal/<input>.json is created (O_EXCL) with
//     the body hash before signing. A second, different body for the same input
//     is refused forever, so two conflicting spends are never signed.
//  5. The intake mnemonic derives the recorded intake address; the intake key is
//     the only key the body needs; signing leaves the body and hash unchanged and
//     adds exactly one witness, from the intake key.
// The input's on-chain state is not checked here (offline). Whoever submits
// re-checks that it is unspent and at depth >= 3, and verifies afterwards.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { MeshWallet, deserializeAddress, signedKeyHashes } from "@meshsdk/core"
import { resolveTxHash } from "@meshsdk/core-cst"
import { ownerOnly } from "./connect.mjs"
import { neededKeys, parseBody } from "./checks.mjs"
import { checkRoles, keyOfPreprod, peerList, planSplit, planWorkerAll, reviewRecovery, reviewSplit, reviewWorkerAll } from "./splitter.mjs"

const HASH = /^[0-9a-f]{64}$/
const REF = /^[0-9a-f]{64}#(0|[1-9][0-9]{0,4})$/

function addressesIn(v, out = []) {
  if (typeof v === "string" && /^addr/.test(v)) out.push(v)
  else if (Array.isArray(v)) v.forEach((x) => addressesIn(x, out))
  else if (v && typeof v === "object") Object.values(v).forEach((x) => addressesIn(x, out))
  return out
}

/** Re-review the record from its bytes. Returns { body, input } or throws. */
export function verifyRecord(record, { addrs, carrierAddress, authorizedLovelace, recoveryApproval, approveAllToWorker, peers = [] }) {
  if (addrs?.network !== "preprod" || addrs.magic !== 1 || !addrs.intake) throw Error("keys are not Preprod keys with an intake address")
  for (const a of [...addressesIn(addrs), ...addressesIn(record), carrierAddress, recoveryApproval, approveAllToWorker, ...peers].filter((x) => x !== undefined))
    if (!String(a).startsWith("addr_test1")) throw Error("not a testnet address: refusing to sign")
  if (!HASH.test(record?.txHash ?? "") || resolveTxHash(record.unsignedCborHex) !== record.txHash) throw Error("record hash does not match its bytes")
  if (record.intakeAddress !== addrs.intake) throw Error("record is for another intake key")
  if (record.step === "S0-split" && record.mode === "worker-all") {
    const r = record.review
    if (r?.mode !== "worker-all") throw Error("record has no review context")
    if (!REF.test(r.transfer?.ref ?? "") || r.transfer.address !== addrs.intake || !/^[1-9][0-9]*$/.test(r.transfer.lovelace)) throw Error("record names no permitted plain transfer")
    // Re-typed by the signer, never taken from the record.
    if (!addrs.worker || approveAllToWorker !== addrs.worker) throw Error("--approve-all-to-worker must repeat the worker address from the keys")
    if (String(authorizedLovelace) !== r.transfer.lovelace || record.plan?.authorized !== r.transfer.lovelace) throw Error("--authorized-lovelace must equal the exact transfer")
    if (JSON.stringify(peers) !== JSON.stringify(r.peers ?? []) || peers.length === 0) throw Error("--peer-worker-addresses differs from the record")
    if (record.recoveryAddress || record.changeRef) throw Error("worker-all has no other destination")
    const roles = { intake: addrs.intake, bootstrap: addrs.bootstrap, worker: addrs.worker, carrier: carrierAddress }
    checkRoles({ ...roles, peers })
    for (const k of ["intake", "worker", "carrier"]) if ((r.roles?.[k] ?? undefined) !== roles[k]) throw Error(`record ${k} address differs from the keys or flags`)
    const plan = planWorkerAll({ transferLovelace: BigInt(r.transfer.lovelace), authorizedLovelace: BigInt(authorizedLovelace) })
    const { body, problems, seed } = reviewWorkerAll(record.unsignedCborHex, { plan, addrs: roles, transferRef: r.transfer.ref })
    if (problems.length) throw Error("S0 refused: " + problems.join("; "))
    if (record.next?.worker?.SD_WORKER_SEED_LOVELACE !== String(seed) || record.next.worker.SD_WORKER_SEED_REF !== `${record.txHash}#1` || record.next.worker.SD_WORKER_COLLATERAL_REF !== `${record.txHash}#0`)
      throw Error("record's worker settings differ from the bytes")
    return { body, input: r.transfer.ref }
  }
  if (record.step === "S0-split") {
    const r = record.review
    if (!r || !["split", "worker"].includes(r.mode) || r.mode !== record.mode) throw Error("record has no review context")
    if (!REF.test(r.transfer?.ref ?? "") || r.transfer.address !== addrs.intake || !/^[1-9][0-9]*$/.test(r.transfer.lovelace)) throw Error("record names no permitted plain transfer")
    if (String(authorizedLovelace) !== record.plan?.authorized) throw Error("--authorized-lovelace differs from the record")
    const worker = r.mode === "worker" || r.withWorker
    if (worker && JSON.stringify(peers) !== JSON.stringify(r.peers ?? [])) throw Error("--peer-worker-addresses differs from the record")
    const recovery = record.recoveryAddress ?? undefined
    // Roles come from the keys directory and flags; the record must agree.
    const roles = { intake: addrs.intake, bootstrap: addrs.bootstrap,worker: worker ? addrs.worker : undefined, carrier: carrierAddress }
    checkRoles({ ...roles, recovery, recoveryApproval: recovery === undefined ? undefined : recoveryApproval, peers: worker ? peers : [] })
    for (const k of ["intake", "worker", "carrier"]) if ((r.roles?.[k] ?? undefined) !== roles[k]) throw Error(`record ${k} address differs from the keys or flags`)
    if (r.mode === "split" && r.roles?.bootstrap !== addrs.bootstrap) throw Error("record bootstrap address differs from the keys")
    const changeAddress = recovery ?? addrs.intake
    if (r.changeAddress !== changeAddress) throw Error("record surplus address differs")
    const plan = planSplit({ transferLovelace: BigInt(r.transfer.lovelace), authorizedLovelace: BigInt(authorizedLovelace), withWorker: r.withWorker, mode: r.mode })
    const { body, problems } = reviewSplit(record.unsignedCborHex, { plan, addrs: roles, transferRef: r.transfer.ref, changeAddress })
    if (problems.length) throw Error("S0 refused: " + problems.join("; "))
    return { body, input: r.transfer.ref }
  }
  if (record.step === "S0-recover") {
    if (!REF.test(record.changeRef ?? "") || !/^[1-9][0-9]*$/.test(record.changeLovelace ?? "")) throw Error("record names no permitted plain surplus")
    checkRoles({ intake: addrs.intake, bootstrap: addrs.bootstrap, worker: addrs.worker, carrier: carrierAddress, recovery: record.recoveryAddress, recoveryApproval })
    const { body, problems } = reviewRecovery(record.unsignedCborHex, { changeRef: record.changeRef, changeLovelace: BigInt(record.changeLovelace), recoveryAddress: record.recoveryAddress })
    if (problems.length) throw Error("recovery refused: " + problems.join("; "))
    return { body, input: record.changeRef }
  }
  throw Error("not an S0 record")
}

/** Durable, per-input: the first body hash recorded for an input is the only one ever signed for it. */
export function journal(keysDir, input, txHash) {
  const dir = join(keysDir, "s0-journal")
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 })
  ownerOnly(dir)
  const file = join(dir, input.replace("#", "-") + ".json")
  try {
    writeFileSync(file, JSON.stringify({ input, txHash }) + "\n", { flag: "wx", mode: 0o600 })
    return "new"
  } catch (e) {
    if (e?.code !== "EEXIST") throw e
    const prior = JSON.parse(readFileSync(file, "utf8"))
    if (prior.input !== input || prior.txHash !== txHash) throw Error(`input ${input} was already signed into ${prior.txHash}; never sign a second body for it`)
    return "same body"
  }
}

export async function signRecord({ keysDir, record, carrierAddress, authorizedLovelace, recoveryApproval, approveAllToWorker, peers = [] }) {
  ownerOnly(keysDir)
  const addrs = JSON.parse(readFileSync(resolve(keysDir, "addresses.json"), "utf8"))
  const { body, input } = verifyRecord(record, { addrs, carrierAddress, authorizedLovelace, recoveryApproval, approveAllToWorker, peers })
  const intakeKey = keyOfPreprod(addrs.intake, "intake address")
  if (JSON.stringify(neededKeys(body, [addrs.intake])) !== JSON.stringify([intakeKey])) throw Error("the body needs keys other than the intake key")
  const phrase = resolve(keysDir, "intake.mnemonic")
  ownerOnly(phrase)
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: readFileSync(phrase, "utf8").trim().split(/\s+/) } })
  await wallet.init?.()
  if ((await wallet.getChangeAddress()) !== addrs.intake) throw Error("the intake mnemonic does not derive the recorded intake address")
  const seen = journal(keysDir, input, record.txHash)
  const signed = await wallet.signTx(record.unsignedCborHex, false, true)
  const witnesses = (await signedKeyHashes(signed)).sort()
  if (resolveTxHash(signed) !== record.txHash) throw Error("signing changed the body hash")
  if (JSON.stringify(parseBody(signed)) !== JSON.stringify(body)) throw Error("signing changed the body")
  if (JSON.stringify(witnesses) !== JSON.stringify([intakeKey])) throw Error("witnesses are not exactly the intake key")
  return {
    step: record.step, txHash: record.txHash, signedCborHex: signed,
    evidence: { input, journal: seen, signer: intakeKey, fee: body.fee, outputs: body.outputs.map((o) => ({ index: o.index, address: o.address, lovelace: o.value.lovelace })), signedBytes: signed.length / 2, submitted: false,
      next: "Before submitting: re-check the input is unspent at depth >= 3. After: confirm the exact outputs at depth >= 3. A submit response alone is not confirmation." },
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  const out = arg("--out")
  try {
    if (!out || !arg("--record") || !arg("--keys")) throw Error("--keys, --record and --out <new file> are required")
    const r = await signRecord({ keysDir: arg("--keys"), record: JSON.parse(readFileSync(arg("--record"), "utf8")), carrierAddress: arg("--carrier-address"),
      authorizedLovelace: arg("--authorized-lovelace") ?? "", recoveryApproval: arg("--approve-recovery"), approveAllToWorker: arg("--approve-all-to-worker"), peers: peerList(arg("--peer-worker-addresses")) })
    writeFileSync(out, JSON.stringify(r, null, 1) + "\n", { flag: "wx", mode: 0o600 })
    console.log(JSON.stringify({ out, step: r.step, txHash: r.txHash, ...r.evidence }, null, 1))
  } catch (e) { console.error("REFUSED " + e.message); process.exit(1) }
}
