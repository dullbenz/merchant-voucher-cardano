// Signing hook for one SealDraw setup transaction, with the disposable
// bootstrap key. It signs only bytes that pass every check, writes the signed
// transaction and its evidence to a new owner-only file, and NEVER submits.
//
//   node src/seal-draw/preprod/sign.mjs --env-file <provider.env> --keys <dir> --carrier-address <addr> --dir <setup dir>
//        --step S1|S2|S3 --out <new file>
//
// Checks, in order (any failure: nothing is signed):
//  1. Pinned Preprod identity (magic, system start, block 5,500,000, parameters).
//  2. Artifact bytes: body hash, fee, inputs, outputs, datums, reference
//     script only at the dedicated carrier address, change and collateral
//     return only to the bootstrap key.
//  3. Dependencies confirmed on chain at depth >= 3 (S2 needs S1; S3 needs S2).
//  4. Not already on chain; every input and collateral input live, unspent,
//     at the bootstrap address; at least MIN_TTL_SLOTS of validity left.
//  5. The key from the mnemonic is the bootstrap key, and the only key needed.
//  6. After signing: same body hash, same parsed body, exactly one valid
//     witness, from the bootstrap key.
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { MeshWallet, deserializeAddress, signedKeyHashes } from "@meshsdk/core"
import { resolveTxHash } from "@meshsdk/core-cst"
import { openProvider, checkIdentity, ownerOnly } from "./connect.mjs"
import { checkArtifact, neededKeys, parseBody, STEPS, MIN_TTL_SLOTS } from "./checks.mjs"
import { stepName, loadArtifact, verifyStep, getOrNull } from "./verify.mjs"

export const DEPENDS = Object.freeze({ [STEPS[1]]: STEPS[0], [STEPS[2]]: STEPS[1] })

export async function signStep({ envFile, keysDir, carrierAddress, dir, step }) {
  ownerOnly(keysDir)
  const addrs = JSON.parse(readFileSync(resolve(keysDir, "addresses.json"), "utf8"))
  const { provider, scrub } = openProvider(envFile)
  try {
    const id = await checkIdentity(provider)
    const a = loadArtifact(dir, step)
    if (!carrierAddress) throw Error("--carrier-address is required")
    const ctx = { bootstrapAddress: addrs.bootstrap, carrierAddress }
    const { body, problems } = checkArtifact(a, ctx)
    if (problems.length) throw Error("artifact refused: " + problems.join("; "))

    const dep = DEPENDS[step]
    let depResult = null
    if (dep) {
      depResult = await verifyStep(provider, id.tip, loadArtifact(dir, dep), ctx)
      if (depResult.status !== "confirmed") throw Error(`${dep} is ${depResult.status} (${depResult.reason ?? ""}); it must be confirmed at depth >= 3 first`)
    }
    if (await getOrNull(provider, "txs/" + body.txHash)) throw Error("already on chain: use verify.mjs, do not re-sign")

    const inputAddresses = []
    for (const r of [...new Set([...body.inputs, ...body.collateral])]) {
      const [h, ix] = r.split("#")
      const src = await getOrNull(provider, `txs/${h}/utxos`)
      const o = src?.outputs?.find(x => x.output_index === Number(ix) && !x.collateral)
      if (!o) throw Error(`input ${r} is not on chain`)
      if (o.consumed_by_tx) throw Error(`input ${r} is already spent by ${o.consumed_by_tx}`)
      if (o.address !== addrs.bootstrap) throw Error(`input ${r} is not at the bootstrap address`)
      inputAddresses.push(o.address)
    }
    if (body.invalidHereafter !== null && Number(body.invalidHereafter) - id.tip.slot < MIN_TTL_SLOTS) throw Error(`validity ends at slot ${body.invalidHereafter}, tip ${id.tip.slot}: rebuild with setup.mjs`)

    ownerOnly(resolve(keysDir, "bootstrap.mnemonic"))
    const words = readFileSync(resolve(keysDir, "bootstrap.mnemonic"), "utf8").trim().split(/\s+/)
    const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } })
    await wallet.init?.()
    if ((await wallet.getChangeAddress()) !== addrs.bootstrap) throw Error("bootstrap mnemonic does not derive the recorded bootstrap address")
    const keyHash = deserializeAddress(addrs.bootstrap).pubKeyHash
    const needed = neededKeys(body, inputAddresses)
    if (JSON.stringify(needed) !== JSON.stringify([keyHash])) throw Error("the transaction needs keys other than the bootstrap key: " + needed.join(","))

    const signed = await wallet.signTx(a.unsignedCborHex, false, true)
    const witnesses = (await signedKeyHashes(signed)).sort()
    if (resolveTxHash(signed) !== a.txHash) throw Error("signing changed the body hash")
    if (JSON.stringify(parseBody(signed)) !== JSON.stringify(body)) throw Error("signing changed the body")
    if (JSON.stringify(witnesses) !== JSON.stringify([keyHash])) throw Error("witnesses are not exactly the bootstrap key: " + witnesses.join(","))

    return {
      step, txHash: a.txHash, signedCborHex: signed,
      evidence: {
        identity: id.rows.map(([n, ok]) => `${ok ? "PASS" : "FAIL"} ${n}`), tipAtSigning: id.tip,
        dependency: depResult && { step: dep, status: depResult.status, depth: depResult.depth, block: depResult.block },
        bodyHash: a.txHash, bodyUnchangedBySigning: true, signer: keyHash, witnessKeyHashes: witnesses,
        fee: body.fee, signedBytes: signed.length / 2, inputs: body.inputs, collateral: body.collateral,
        validity: { invalidBefore: body.invalidBefore, invalidHereafter: body.invalidHereafter, slotsLeft: body.invalidHereafter === null ? null : Number(body.invalidHereafter) - id.tip.slot },
        expect: a.expect, submitted: false,
        next: "Dot submits these exact bytes; then run verify.mjs --step " + step.slice(0, 2) + ". A submit response alone is not confirmation.",
      },
    }
  } catch (e) { throw Error(scrub(e?.message ?? e)) }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  const out = arg("--out"), step = stepName(arg("--step") ?? "")
  if (!out || !step) throw Error("--step S1|S2|S3 and --out <new file> are required")
  try {
    const r = await signStep({ envFile: arg("--env-file"), keysDir: arg("--keys"), carrierAddress: arg("--carrier-address"), dir: arg("--dir"), step })
    writeFileSync(out, JSON.stringify(r, null, 1) + "\n", { flag: "wx", mode: 0o600 })
    console.log(JSON.stringify({ out, step: r.step, txHash: r.txHash, ...r.evidence }, null, 1))
  } catch (e) { console.error("REFUSED " + e.message); process.exit(1) }
}
