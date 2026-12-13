// Browser-side launcher for the private canary. Node built-ins only.
// Serve a vetted local release bundle. No wallet, operator or provider key.
import { createServer } from "node:https"
import { lstatSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { createPrivateKey, X509Certificate } from "node:crypto"
import {
  loopback,
  participantBridge,
  participantOrigin,
  privateKey,
  transportConfig,
} from "./private-transport.mjs"

const validPath = /^\/(?:index\.html|assets\/[\w.-]+\.(?:css|js|woff2))$/
export function releaseAssets(dir, digest) {
  const paths = ["index.html", ...readdirSync(join(dir, "assets")).map((s) => "assets/" + s)]
  const items = new Map()
  if (!lstatSync(join(dir, "assets")).isDirectory()) throw Error("Invalid asset directory")
  for (const name of paths) {
    if (!validPath.test("/" + name) || !lstatSync(join(dir, name)).isFile()) throw Error("Unexpected asset")
    items.set("/" + name, readFileSync(join(dir, name)))
  }
  const entry = items
    .get("/index.html")
    .toString()
    .match(/src="(\/assets\/[\w.-]+\.js)"/)?.[1]
  if (!/^[a-f0-9]{64}$/.test(digest) || !entry || !items.get(entry)?.includes(digest))
    throw Error("Rebuild with release pin")
  return items
}

export function browserServer(tls, origin, assets, handler) {
  const server = createServer(tls, (req, res) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    )
    if ("https://" + req.headers.host !== origin || (req.headers.origin && req.headers.origin !== origin))
      return res.writeHead(403).end()
    if (req.url.startsWith("/api/v1/")) return handler(req, res).catch(() => res.destroy())
    const name = req.url === "/" ? "/index.html" : req.url
    if (req.method !== "GET" || !assets.has(name)) return res.writeHead(404).end()
    const type = { html: "text/html", js: "text/javascript", css: "text/css", woff2: "font/woff2" }[
      name.split(".").at(-1)
    ]
    res.writeHead(200, { "Content-Type": type }).end(assets.get(name))
  })
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  return server
}

function main() {
  const mode = process.argv[2] ?? "disabled"
  const env = process.env
  if (process.argv.length > 3 || env.SD_WORKER_MNEMONIC_FILE || env.SD_PROVIDER || env.SD_APPROVE_PREPROD)
    throw Error("Use a separate browser environment")
  const config = transportConfig(env, mode)
  const tls = { cert: readFileSync(env.SD_TLS_CERT), key: privateKey(env.SD_TLS_KEY) }
  const browser = new X509Certificate(tls.cert)
  if (!browser.checkIP(loopback) || browser.checkPrivateKey(createPrivateKey(config.tls.key)))
    throw Error("Use an independent trusted browser certificate")
  const assets = releaseAssets(env.SD_WEB_DIST, config.digest)
  const server = browserServer(tls, participantOrigin, assets, participantBridge(config))
  server.once("error", () => {
    console.error("Private browser listener unavailable.")
    process.exitCode = 1
  })
  server.listen(Number(new URL(participantOrigin).port), loopback, () => console.log(participantOrigin, mode))
  const stop = () => server.close()
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  setTimeout(stop, Math.max(0, config.until - Date.now())).unref()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch {
    console.error("Private browser stopped. Check the local build, pin, expiry and TLS certificates.")
    process.exitCode = 1
  }
}
