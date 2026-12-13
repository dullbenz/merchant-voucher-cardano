// Single-operator, loopback HTTPS canary. This process has no signing key.
import { browserServer, releaseAssets } from "./participant-browser.mjs"
import {
  privateIngress,
  loopback,
  ingressPort,
  participantOrigin,
  transportConfig,
} from "./private-transport.mjs"
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs"
import { join, resolve } from "node:path"
import { createApp } from "../service/app.ts"
import { FileStore } from "../service/store.ts"
import { ownerOnly } from "./connect.mjs"
import { workerFunding, connectRuntime, verifyFinal, submitTransport, requireCheck } from "./runtime.mjs"
import { addressHex } from "../adapters/common.mjs"

// An operator can check both real script redeemers before the first draw.
// Only the public worker outrefs are read. No key, witness or submitting port.
async function evaluateCreate(runtime) {
  const { dep, tip, builder } = runtime
  const { seed, reserved, address } = await workerFunding(runtime, env)
  const changeHex = addressHex(address)
  const built = await builder.build({
    action: "create",
    deploymentId: dep.id,
    manifestDigest: dep.manifestDigest,
    feeCapLovelace: "2000000",
    params: { presetId: "1", creatorSeedRef: seed },
    window: { lowerSlot: String(tip.slot), upperSlotExclusive: String(tip.slot + 180) },
    wallet: { changeHex, receiveHex: changeHex, utxoRefs: [seed], collateralRefs: [reserved] },
    expectedRefs: [dep.factoryRef, dep.settingsRef],
  })
  const units = await verifyFinal(runtime, built.unsignedTxCbor, built.bodyHash)
  requireCheck(
    units.length === 2 && units.some((u) => u.tag === "mint") && units.some((u) => u.tag === "spend"),
    "expected both scripts",
  )
  console.log(
    JSON.stringify({
      test: "Preprod unsigned create",
      role: "worker public test outputs",
      height: tip.height,
      slot: tip.slot,
      bytes: built.unsignedTxCbor.length / 2,
      fee: built.feeLovelace,
      bodyHash: built.bodyHash,
      units,
      signed: false,
      submitted: false,
    }),
  )
}
const env = process.env
const digest = env.VITE_SEALDRAW_MANIFEST_SHA256
const command = process.argv[2] ?? "disabled"
const paired = command.startsWith("private-")
const mode = paired ? command.slice("private-".length) : command
const origin = paired ? participantOrigin : "https://127.0.0.1:38451"
const active = mode === "open" || mode === "exits"

async function main() {
  process.umask(0o077)
  requireCheck(
    process.argv.length <= 3 && ["check", "evaluate", "disabled", "open", "exits"].includes(mode),
    "mode",
  )
  // Pairing never applies to setup or evaluator modes. The existing local
  // launcher stays independent, with its original host and approval.
  const pair = paired ? transportConfig(env, mode) : null
  if (pair) requireCheck(!env.SD_WORKER_MNEMONIC_FILE, "keep the worker signer separate")
  if (active) requireCheck(env.SD_APPROVE_PREPROD === digest, "explicit pin approval")
  const runtime = await connectRuntime({
    envFile: env.SD_PROVIDER,
    manifestPath: env.SD_MANIFEST,
    digest,
    blueprintPath: resolve("../blueprint/plutus.json"),
  })
  const { dep, tip, chain, builder } = runtime
  const draws = await chain.listDraws({ deploymentId: dep.id, limit: 8 })
  console.log(
    JSON.stringify({
      network: "preprod",
      mode,
      release: dep.id,
      digest,
      slot: tip.slot,
      remaining: dep.remainingCreates,
      draws: draws.items.length,
      secondSource: false,
      worker: "separate",
    }),
  )
  if (mode === "check") return
  if (mode === "evaluate") return evaluateCreate(runtime)
  if (!pair) ownerOnly(env.SD_TLS_KEY)
  const assets = pair ? null : releaseAssets(env.SD_WEB_DIST, digest)
  const tls = pair ? null : { cert: readFileSync(env.SD_TLS_CERT), key: readFileSync(env.SD_TLS_KEY) }
  const state = env.SD_STATE
  mkdirSync(state, { recursive: true, mode: 0o700 })
  ownerOnly(state)

  const lock = join(state, "api.lock")
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 })
  process.on("exit", () => unlinkSync(lock))
  const journal = join(state, digest + ".jsonl")
  if (existsSync(journal)) ownerOnly(journal)
  const store = FileStore.open(journal)
  const send = active ? submitTransport(env.SD_PROVIDER) : null
  const submitter = {
    async submit(cbor, hash) {
      if (!send || (pair && Date.now() >= pair.until))
        return { kind: "rejected", reason: "Submissions disabled." }
      try {
        const units = await verifyFinal(runtime, cbor, hash)
        console.log(JSON.stringify({ checked: hash, units, bytes: cbor.length / 2 }))
      } catch {
        return { kind: "rejected", reason: "Final checks failed before submission." }
      }
      if (pair && Date.now() >= pair.until) return { kind: "rejected", reason: "Private session expired." }
      return send(cbor, hash)
    },
  }
  const api = createApp({
    chain,
    builder,
    store,
    submitter,
    clock: { nowMs: Date.now },
    config: { network: "preprod", origin, manifestDigest: digest },
    writeMode: () => (pair && Date.now() >= pair.until ? "disabled" : mode),
    workerStatus: () => "unknown",
    log: (e) => console.log(JSON.stringify({ route: e.route, status: e.status, ms: e.ms, code: e.code })),
  })
  const server = pair ? privateIngress(pair, api) : browserServer(tls, origin, assets, api)
  server.on("error", () => {
    console.error("Cannot bind local HTTPS.")
    process.exit(1)
  })
  server.listen(pair ? ingressPort : 38451, loopback, () =>
    console.log(pair ? "Private participant ingress" : origin, mode),
  )
  const stop = () =>
    server.close(async () => {
      await store.close()
      process.exit(0)
    })
  if (pair) setTimeout(stop, Math.max(0, pair.until - Date.now())).unref()
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
}
main().catch(() => {
  console.error(
    "Canary stopped. Check the blueprint, provider, deployed manifest, pin, local TLS, assets and owner-only state directory.",
  )
  process.exitCode = 1
})
