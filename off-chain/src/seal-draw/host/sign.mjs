// Signing hook for one SealDraw V3 setup transaction, with the disposable
// bootstrap key. It signs only bytes that pass every check, writes the signed
// transaction and its evidence to a new owner-only file, and NEVER submits.
//
//   node --import tsx src/seal-draw/host/sign.mjs --network <mainnet|preprod> --env-file <provider.env>
//        --keys <dir> --dir <setup dir> --step S1|S2|S3|S4|S5 --out <new file>
//
// The bootstrap and reference addresses come from the keys directory's addresses.json.
//
// Checks, in order (any failure: nothing is signed):
//  1. The pinned identity of the named network (magic, system start, a pinned
//     block, parameters); the keys directory is for that network.
//  2. Artifact bytes: body hash, fee, inputs, outputs, datums, reference
//     scripts only at the dedicated reference address (S3, S4), the verifier
//     registration only in S5, no validity bound, change and collateral
//     return only to the bootstrap key.
//  3. The step before is confirmed on chain at depth >= 3 (S2 needs S1, S3
//     needs S2, S4 needs S3, S5 needs S4).
//  4. Not already on chain; every input and collateral input live, unspent,
//     at the bootstrap address.
//  5. The key from the mnemonic is the bootstrap key, and the only key needed.
//  6. After signing: same body hash, same parsed body, exactly one valid
//     witness, from the bootstrap key.
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { MeshWallet, deserializeAddress, signedKeyHashes } from "@meshsdk/core"
import { resolveTxHash } from "@meshsdk/core-cst"
import { openProvider, checkIdentity, ownerOnly } from "./connect.mjs"
import { checkArtifact, neededKeys, parseBody, STEPS } from "./checks.mjs"
import { readAddresses } from "./setup.mjs"
import { stepName, loadArtifact, verifyStep, getOrNull } from "./verify.mjs"
import { networkOf } from "../chain/abi.mjs"

/** Each step needs the one before it confirmed. */
export const DEPENDS = Object.freeze(Object.fromEntries(STEPS.slice(1).map((s, i) => [s, STEPS[i]])))

export async function signStep({ network, envFile, keysDir, dir, step }) {
  const net = networkOf(network)
  ownerOnly(keysDir)
  const addrs = readAddresses(keysDir, net.name)
  const { provider, scrub } = openProvider(envFile, net.name)
  try {
    const id = await checkIdentity(provider, net.name)
    const a = loadArtifact(dir, step)
    const ctx = { bootstrapAddress: addrs.bootstrap, referenceAddress: addrs.reference }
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

    const phrase = resolve(keysDir, "bootstrap.mnemonic")
    ownerOnly(phrase)
    const words = readFileSync(phrase, "utf8").trim().split(/\s+/)
    const wallet = new MeshWallet({ networkId: net.id, key: { type: "mnemonic", words } })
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
      step, network: net.name, txHash: a.txHash, signedCborHex: signed,
      evidence: {
        identity: id.rows.map(([n, ok]) => `${ok ? "PASS" : "FAIL"} ${n}`), tipAtSigning: id.tip,
        dependency: depResult && { step: dep, status: depResult.status, depth: depResult.depth, block: depResult.block },
        bodyHash: a.txHash, bodyUnchangedBySigning: true, signer: keyHash, witnessKeyHashes: witnesses,
        fee: body.fee, signedBytes: signed.length / 2, inputs: body.inputs, collateral: body.collateral,
        certificates: body.certificates, expect: a.expect, submitted: false,
        next: "Submit these exact bytes; then run verify.mjs --step " + step.slice(0, 2) + ". A submit response alone is not confirmation.",
      },
    }
  } catch (e) { throw Error(scrub(e?.message ?? e)) }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  try {
    const out = arg("--out"), step = stepName(arg("--step") ?? "all")
    if (!out || !step) throw Error("--step S1|S2|S3|S4|S5 and --out <new file> are required")
    const r = await signStep({ network: arg("--network"), envFile: arg("--env-file"), keysDir: arg("--keys"), dir: arg("--dir"), step })
    writeFileSync(out, JSON.stringify(r, null, 1) + "\n", { flag: "wx", mode: 0o600 })
    console.log(JSON.stringify({ out, step: r.step, txHash: r.txHash, ...r.evidence }, null, 1))
  } catch (e) { console.error("REFUSED " + e.message); process.exit(1) }
}
