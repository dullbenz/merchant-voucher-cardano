// Single-operator, loopback HTTPS canary. This process has no signing key.
import { createServer } from "node:https"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  unlinkSync,
  lstatSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { createApp } from "../service/app.ts"
import { FileStore } from "../service/store.ts"
import { ownerOnly } from "./connect.mjs"
import { connectRuntime, verifyFinal, submitTransport, requireCheck } from "./runtime.mjs"
import { addressHex } from "../adapters/common.mjs"

// An operator can check both real script redeemers before the first draw.
// Only the public worker outrefs are read. No key, witness or submitting port.
async function evaluateCreate(runtime) {
  const { dep, provider, tip, builder } = runtime
  const tx = await provider.get("txs/" + runtime.manifest.parameters.bootstrapRef.txHash + "/utxos")
  const seed = runtime.manifest.parameters.bootstrapRef.txHash + "#2",
    reserved = runtime.manifest.parameters.bootstrapRef.txHash + "#3"
  const output = tx.outputs.find((x) => x.output_index === 2)
  requireCheck(
    output &&
      !output.consumed_by_tx &&
      tx.outputs.some((x) => x.output_index === 3 && x.address === output.address && !x.consumed_by_tx),
    "worker funding changed",
  )
  const changeHex = addressHex(output.address)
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
const mode = process.argv[2] ?? "disabled"
const host = "127.0.0.1:38451",
  origin = "https://" + host
const active = mode === "open" || mode === "exits"
const validPath = /^\/(?:index\.html|assets\/[\w.-]+\.(?:css|js|woff2))$/
function files(dir) {
  const paths = ["index.html", ...readdirSync(join(dir, "assets")).map((s) => "assets/" + s)]
  const items = new Map()
  for (const name of paths) {
    requireCheck(validPath.test("/" + name) && lstatSync(join(dir, name)).isFile(), "unexpected asset")
    items.set("/" + name, readFileSync(join(dir, name)))
  }
  const entry = items
    .get("/index.html")
    .toString()
    .match(/src="(\/assets\/[\w.-]+\.js)"/)?.[1]
  requireCheck(entry && items.get(entry)?.includes(digest), "rebuild with release pin")
  return items
}

async function main() {
  process.umask(0o077)
  requireCheck(
    process.argv.length <= 3 && ["check", "evaluate", "disabled", "open", "exits"].includes(mode),
    "mode",
  )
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
  const assets = files(env.SD_WEB_DIST)
  const state = env.SD_STATE
  mkdirSync(state, { recursive: true, mode: 0o700 })
  ownerOnly(state)
  ownerOnly(env.SD_TLS_KEY)
  const tls = { cert: readFileSync(env.SD_TLS_CERT), key: readFileSync(env.SD_TLS_KEY) }
  const lock = join(state, "api.lock")
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 })
  process.on("exit", () => unlinkSync(lock))
  const journal = join(state, digest + ".jsonl")
  if (existsSync(journal)) ownerOnly(journal)
  const store = FileStore.open(journal)
  const send = active ? submitTransport(env.SD_PROVIDER) : null
  const submitter = {
    async submit(cbor, hash) {
      if (!send) return { kind: "rejected", reason: "Submissions disabled." }
      try {
        const units = await verifyFinal(runtime, cbor, hash)
        console.log(JSON.stringify({ checked: hash, units, bytes: cbor.length / 2 }))
      } catch {
        return { kind: "rejected", reason: "Final checks failed before submission." }
      }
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
    writeMode: () => mode,
    workerStatus: () => "unknown",
    log: (e) => console.log(JSON.stringify({ route: e.route, status: e.status, ms: e.ms, code: e.code })),
  })
  const server = createServer(tls, (req, res) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    )
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin))
      return res.writeHead(403).end()
    if (req.url.startsWith("/api/v1/")) return api(req, res).catch(() => res.destroy())
    const name = req.url === "/" ? "/index.html" : req.url
    if (req.method !== "GET" || !assets.has(name)) return res.writeHead(404).end()
    const type = { html: "text/html", js: "text/javascript", css: "text/css", woff2: "font/woff2" }[
      name.split(".").at(-1)
    ]
    res.writeHead(200, { "Content-Type": type }).end(assets.get(name))
  })
  server.on("error", () => {
    console.error("Cannot bind local HTTPS.")
    process.exit(1)
  })
  server.listen(38451, "127.0.0.1", () => console.log(origin + " " + mode))
  const stop = () =>
    server.close(async () => {
      await store.close()
      process.exit(0)
    })
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
}
main().catch(() => {
  console.error(
    "Canary stopped. Check the blueprint, provider, deployed manifest, pin, local TLS, assets and owner-only state directory.",
  )
  process.exitCode = 1
})
