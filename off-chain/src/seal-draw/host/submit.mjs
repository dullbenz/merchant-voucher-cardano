// Submits one signed setup transaction (sign.mjs output) and nothing else.
//
//   node --import tsx src/seal-draw/host/submit.mjs --network <mainnet|preprod> --env-file <provider.env> --signed <S<n>.signed.json>
//
// It refuses a record for another network, bytes that do not hash to the
// recorded transaction hash, or a record that was not signed by sign.mjs.
// The response is not confirmation: run verify.mjs for the step afterwards.
// On an "unknown" outcome, do not re-sign; follow the original hash.
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { resolveTxHash } from "@meshsdk/core-cst"
import { networkOf } from "../chain/abi.mjs"
import { STEPS } from "./checks.mjs"
import { ownerOnly } from "./connect.mjs"
import { submitTransport } from "./runtime.mjs"

/** The signed record, checked: right network, a setup step, bytes matching the hash. */
export function readSigned(path, network) {
  const net = networkOf(network)
  ownerOnly(path)
  const r = JSON.parse(readFileSync(path, "utf8"))
  if (r?.network !== net.name) throw Error("signed record is for " + r?.network + ", not " + net.name)
  if (!STEPS.includes(r.step)) throw Error("not a setup step record")
  if (typeof r.signedCborHex !== "string" || !/^([0-9a-f]{2})+$/.test(r.signedCborHex)) throw Error("signed bytes missing")
  if (!/^[0-9a-f]{64}$/.test(r.txHash ?? "") || resolveTxHash(r.signedCborHex) !== r.txHash) throw Error("signed bytes do not match the recorded hash")
  if (r.evidence?.bodyUnchangedBySigning !== true) throw Error("not a sign.mjs record")
  return r
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  try {
    const network = arg("--network")
    const r = readSigned(arg("--signed"), network)
    const outcome = await submitTransport(arg("--env-file"), network, e => console.error("submit outcome unknown: " + (e?.status ? "HTTP " + e.status : "no response")))(r.signedCborHex, r.txHash)
    console.log(JSON.stringify({ step: r.step, txHash: r.txHash, outcome: outcome.kind, next: "run verify.mjs --step " + r.step.slice(0, 2) }))
    process.exitCode = outcome.kind === "accepted" ? 0 : 3
  } catch (e) {
    console.error("submit refused: " + (e?.message ?? e))
    process.exitCode = 1
  }
}
