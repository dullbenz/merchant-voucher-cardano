// The deployer's loopback health listener: GET /api/v1/context only, through
// the same app with the public origin. Offline: a stub app, an ephemeral port.
import { afterEach, describe, expect, it } from "vitest"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"
import { healthServer, HEALTH_PORT } from "./releases-service.mjs"

let server: Server | undefined
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())))

const seen: { method: string; url: string; origin: string }[] = []
const api = async (req: any, res: any) => {
  seen.push({ method: req.method, url: req.url, origin: req.headers.origin })
  res.writeHead(200, { "Content-Type": "application/json" })
  res.end(JSON.stringify({ identity: { ok: true } }))
}
const start = async () => {
  server = healthServer(api)
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()))
  return "http://127.0.0.1:" + (server!.address() as AddressInfo).port
}

describe("releases health listener", () => {
  it("listens on its own port, distinct from the routed 18793", () => {
    expect(HEALTH_PORT).toBe(18794)
  })

  it("answers GET /api/v1/context through the app with the public origin", async () => {
    seen.length = 0
    const base = await start()
    const r = await fetch(base + "/api/v1/context")
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ identity: { ok: true } })
    expect(seen).toEqual([{ method: "GET", url: "/api/v1/context", origin: "https://sealdraw.vercel.app" }])
  })

  it("refuses every other method, path or query without reaching the app", async () => {
    seen.length = 0
    const base = await start()
    for (const [method, path] of [["POST", "/api/v1/context"], ["GET", "/api/v1/context?x=1"], ["GET", "/api/v1/draws"],
      ["POST", "/api/v1/intents"], ["GET", "/api/v1/results"], ["GET", "/"], ["DELETE", "/api/v1/context"]]) {
      const r = await fetch(base + path, { method })
      expect(r.status, method + " " + path).toBe(404)
    }
    expect(seen).toEqual([])
  })
})
