// Preprod hosted participant API. No signer, no worker endpoints, no arbitrary CBOR submission.
// Run from off-chain with node --import tsx src/seal-draw/preprod/judge.mjs [disabled|exits|open].
import { createServer } from "node:http"
import { createArchiveReader } from "./archive.mjs"
import { createWalletHistory } from "./wallet-history.mjs"
import { archiveRoute } from "./archive-route.mjs"
import { Readable } from "node:stream"
import { pathToFileURL } from "node:url"
import { resolve, join } from "node:path"
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { signedKeyHashes } from "@meshsdk/core"
import { allowed, authenticate, intentKey, origin, readOnly, receive, refuse } from "../../../../lace-hosting/routes.mjs"
import { createApp } from "../service/app.ts"
import { FileStore } from "../service/store.ts"
import { ApiError } from "../service/errors.ts"
import { EXIT_ACTIONS } from "../service/manifest.ts"
import { keyOf } from "../chain/manifest.mjs"
import { addressBech32 } from "../adapters/common.mjs"
import { ownerOnly } from "./connect.mjs"
import { connectRuntime, requireCheck, submitTransport, verifyFinal } from "./runtime.mjs"

export const pin = "243baca2e6c5ea261d584a32afdd81b4072efbf809211616cb155bfd64c16b0d"

export function judgeMode(env, mode = "disabled") {
  requireCheck(env.VITE_SEALDRAW_MANIFEST_SHA256 === pin && !env.SD_WORKER_MNEMONIC_FILE, "scope")
  requireCheck(["disabled","exits","open"].includes(mode), "mode")
  if (mode !== "disabled") requireCheck(env.SD_APPROVE_PREPROD === pin, "approval")
  return mode
}

export function heartbeat(path, now = Date.now()) {
  try {
    const file = lstatSync(path)
    if (!file.isFile() || file.size > 256 || (file.mode & 0o022)) return false
    const status = JSON.parse(readFileSync(path, "utf8"))
    return status.pin === pin && status.running === true && Number.isSafeInteger(status.ms) &&
      status.ms <= now && now - status.ms < 90000
  } catch { return false }
}

// A worker can pay for a fill, but a participant can also fill in Lace.
// Worker health informs the UI and never decides which wallet actions are allowed.
export function participantControls(env, requested) {
  const mode = judgeMode(env, requested)
  return {
    writeMode: () => mode,
    workerStatus: () => heartbeat(env.SD_WORKER_HEARTBEAT) ? "online" : "unknown",
  }
}

export function ingress(secret, getMode, api, results) {
  requireCheck(/^[a-f0-9]{64}$/.test(secret), "route")
  const valid = authenticate(secret)
  const server = createServer(async (req, res) => {
    try {
      const method = req.method
      const path = req.url.split("?")[0]
      if (!allowed(method, path) || new URL(req.url, origin).pathname !== path) return refuse(res,404)
      if (!req.headers["x-sealdraw-route"]) return refuse(res,401)
      const body = await receive(req)
      if (!valid(method, req.url, req.headers, body)) return refuse(res,401)
      if (req.headers.origin !== origin) return refuse(res,403)
      if (!readOnly(method,path) && method === "POST" &&
          (getMode() === "disabled" || !intentKey(req.headers["idempotency-key"]))) return refuse(res,403)
      if (method === "GET" && path === "/api/v1/results") {
        return results ? await results(req.url, res) : refuse(res,404)
      }
      const request = Object.assign(Readable.from([body]), {
        headers:req.headers, method, url:req.url, socket:req.socket,
      })
      await api(request, res)
    } catch {
      if (!res.headersSent) refuse(res,503)
      else res.destroy()
    }
  })
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  return server
}

export function restrictDeployment(dep, mode) {
  if (!dep || dep.manifestDigest !== pin || !(dep.remainingCreates >= 0 && dep.remainingCreates <= 8)) return null
  const capabilities = mode === "open" ? dep.capabilities
    : mode === "exits" ? dep.capabilities.filter(a => EXIT_ACTIONS.includes(a)) : []
  return { ...dep, capabilities }
}

async function main() {
  process.umask(0o077)
  requireCheck(process.argv.length <= 3, "arguments")
  const env = process.env
  const { writeMode, workerStatus } = participantControls(env, process.argv[2])
  const mode = writeMode()
  const runtime = await connectRuntime({
    envFile:env.SD_PROVIDER, manifestPath:env.SD_MANIFEST, digest:pin,
    blueprintPath:resolve("../blueprint/plutus.json"),
  })
  const { manifest, dep } = runtime
  requireCheck(restrictDeployment(dep,mode) && dep.settingsRef && dep.factoryRef, "deployment")
  const roles = new Set([manifest.bootstrapAddress, manifest.drawReferenceAddress, env.SD_WORKER_ADDRESS]
    .map(address => keyOf(address, "pilot role")))
  requireCheck(roles.size === 3, "role overlap")
  const chain = { ...runtime.chain,
    deployment: async () => restrictDeployment(await runtime.chain.deployment(),mode),
  }
  const builder = { ...runtime.builder,
    async build(req) {
      const { wallet } = req
      if ([wallet.changeHex, wallet.receiveHex].some(hex => roles.has(keyOf(addressBech32(hex), "participant"))))
        throw new ApiError("wrong_account", "Use a separate participant account in Lace.")
      return runtime.builder.build(req)
    },
  }
  const state = env.SD_STATE
  ownerOnly(state)
  requireCheck(lstatSync(state).isDirectory(), "state")
  const lock = join(state,"api.lock")
  writeFileSync(lock, String(process.pid), {flag:"wx",mode:0o600})
  process.on("exit", () => unlinkSync(lock))
  const journal = join(state,pin + ".jsonl")
  const file = lstatSync(journal,{throwIfNoEntry:false})
  if (file) {
    requireCheck(file.isFile() && file.nlink === 1, "journal")
    ownerOnly(journal)
  }
  const store = FileStore.open(journal)
  const send = mode === "disabled" ? null : submitTransport(env.SD_PROVIDER)
  const submitter = {
    async submit(cbor, hash) {
      try {
        requireCheck(send, "disabled")
        const record = await store.read(v => v.intentByTx(hash))
        requireCheck(record?.deploymentId === dep.id && record.bodyHash === hash, "intent")
        const signers = await signedKeyHashes(cbor)
        requireCheck(signers.length > 0 && !signers.some(k => roles.has(k)), "role")
        await verifyFinal(runtime, cbor, hash)
        requireCheck(mode === "open" || EXIT_ACTIONS.includes(record.action), "paused")
      } catch {
        return { kind:"rejected", reason:"Final checks failed before submission." }
      }
      return send(cbor, hash)
    },
  }
  const api = createApp({ chain, builder, store, submitter, clock:{nowMs:Date.now},
    config:{ network:"preprod", origin, manifestDigest:pin },
    writeMode, workerStatus, walletHistory:createWalletHistory({provider:runtime.provider,manifest}),
    log: ({route,status,ms,code}) => console.log(JSON.stringify({route,status,ms,code})),
  })
  const results = archiveRoute(createArchiveReader({provider:runtime.provider, manifest}), dep.id)
  const server = ingress(readFileSync(env.SEALDRAW_ROUTE_FILE, "utf8").trim(), writeMode, api, results)
  server.on("error", () => process.exit(1))
  server.listen(18791,"127.0.0.1", () =>
    console.log(JSON.stringify({preprod:dep.id, mode, remaining:dep.remainingCreates})))
  const stop = () => server.close(async () => { await store.close(); process.exit(0) })
  process.once("SIGINT",stop)
  process.once("SIGTERM",stop)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => { console.error("Judge API stopped. Check identity, pin, provider, roles and state."); process.exitCode=1 })
