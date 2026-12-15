// Started via IPC by seal-draw-web/tests/integration.mjs. The browser can reach
// only the normal API and the test build. The clock and ledger use IPC only.
import { createServer } from "node:https"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import assert from "node:assert/strict"
import { ledgerFor } from "./ledger.mjs"
import { createApp } from "../../src/seal-draw/service/app.ts"
import { ApiError } from "../../src/seal-draw/service/errors.ts"
import { MemoryStore } from "../../src/seal-draw/service/store.ts"
import { createChainReader } from "../../src/seal-draw/adapters/chain-reader.mjs"
import { createTxBuilder } from "../../src/seal-draw/adapters/tx-builder.mjs"
import { createWorker } from "../../src/seal-draw/worker/worker.mjs"
if (!process.send) throw Error("Run the local integration test")
const [folder, key, buyerKey] = process.argv.slice(2)
const world = ledgerFor(key, buyerKey)
const chain = createChainReader(world)
let worker = createWorker({ ...world, reader: chain })
const builder = createTxBuilder({ ...world, reader: chain, ApiError })
const submissions = []
const originalBuild = builder.build.bind(builder)
builder.build = async (request) => {
  const built = await originalBuild(request)
  if (!submissions.length) {
    const fail = world.ledger.ledgerFailures(Buffer.from(built.unsignedTxCbor, "hex"))
    assert(
      fail.some((reason) => reason.includes("MissingVKeyWitnessesUTXOW")),
      JSON.stringify(fail),
    )
  }
  return built
}
const submitter = {
  async submit(cbor, hash) {
    try {
      assert.equal(await world.send(cbor), hash)
      if (!submissions.length) {
        const replay = world.ledger.ledgerFailures(Buffer.from(cbor, "hex"))
        assert(
          replay.some((reason) => reason.includes("BadInputsUTxO")),
          JSON.stringify(replay),
        )
        console.log("PASS ledger rejects unsigned create and replay of consumed inputs")
      }
      submissions.push(hash)
      return { kind: "accepted" }
    } catch (e) {
      console.error(e.message)
      return { kind: "rejected", reason: "local ledger rejection" }
    }
  },
}
const tls = { key: readFileSync(join(folder, "key.pem")), cert: readFileSync(join(folder, "cert.pem")) }
let api
const server = createServer(tls, (req, res) => {
  const url = new URL(req.url, "https://127.0.0.1")
  // The results archive is a separate host reader (host/archive.mjs) over
  // indexer history this ledger does not keep: serve an empty, well-formed feed.
  if (url.pathname === "/api/v1/results" && req.method === "GET") {
    assert.equal(url.searchParams.get("deploymentId"), world.manifest.id)
    const body = { apiVersion: 1, requestId: "local", deploymentId: world.manifest.id, items: [], nextCursor: null }
    return res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body))
  }
  if (url.pathname.startsWith("/api/v1/")) return api(req, res)
  const name = url.pathname === "/" ? "/index.html" : url.pathname
  if (!/^\/(?:index\.html|assets\/[\w.-]+)$/.test(name)) return res.writeHead(404).end()
  const type = { html: "text/html", js: "text/javascript", css: "text/css", woff2: "font/woff2" }[
    name.split(".").at(-1)
  ]
  try {
    const file = readFileSync(join(folder, "web", name))
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }).end(file)
  } catch {
    res.writeHead(404).end()
  }
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const origin = "https://127.0.0.1:" + server.address().port
api = createApp({
  chain,
  builder,
  clock: world.clock,
  store: new MemoryStore(),
  submitter,
  config: { origin, network: "preprod", manifestDigest: world.manifest.manifestDigest },
  workerStatus: () => "online",
  log: (e) => {
    if (e.status >= 400) console.warn(e.route, e.status, e.code)
  },
})
process.on("disconnect", () => process.exit(0))
async function control(op, id) {
  if (op === "wallet") return world.snapshot(id)
  if (op === "ready") return { origin, digest: world.manifest.manifestDigest, time: world.clock.nowMs() }
  if (op === "totals") return { submissions, ledger: world.records.size }
  if (op === "status") return (await chain.getDraw(world.manifest.id, id))?.view
  if (op === "nextAction") {
    world.advance(65)
    return world.clock.nowMs()
  }
  const state = await chain.drawState(id)
  const t = state.pot.datum.terms
  if (["seal", "verify", "refund"].includes(op)) {
    const time = { seal: t.close, verify: t.sealEnd, refund: t.refundAt }[op]
    const delta = (Number(time) - world.clock.nowMs()) / 1000
    assert(delta >= 0)
    world.advance(delta)
  } else if (op === "fill" || op === "settle") {
    const steps = []
    for (let i = 0; i < 100; i++) {
      const r = await worker.runStep(id, BigInt(world.clock.nowMs()))
      if (r.job === "claim_pending") break
      assert(r.txHash, "Worker stopped at " + r.job + " " + r.reason)
      const observation = await worker.runStep(id, BigInt(world.clock.nowMs()))
      assert.equal(observation.job, "confirmed", observation.reason)
      assert.equal(observation.txHash, r.txHash)
      steps.push(r.job)
      if (r.job === "progress" && steps.filter((j) => j === "progress").length === 2) {
        // No cached schedule may be required to continue a confirmed checkpoint.
        worker = createWorker({ ...world, reader: chain })
      }
      if (op === "fill") {
        assert.equal(r.job, "fill")
        break
      }
    }
    if (op === "settle") {
      assert.equal(steps.at(-1), "sweep")
      assert(steps.includes("settle") && steps.includes("begin") && steps.includes("merge"))
      console.log(
        "PASS signed proof pipeline, " +
          steps.filter((x) => x === "progress").length +
          " verified checkpoints, settlement and sweep",
      )
    }
  } else throw Error("Unexpected control command")
  return world.clock.nowMs()
}
process.on("message", async ({ seq, op, id }) => {
  try {
    process.send({ seq, result: await control(op, id) })
  } catch (e) {
    process.send({ seq, error: e.stack?.slice(0, 1300) })
  }
})
process.send({ ready: true })
