// The authenticated participant ingress calls this only for GET /api/v1/results.
import { randomUUID } from "node:crypto"
import { refuse } from "../../../../lace-hosting/routes.mjs"

export function archiveRoute(reader, deploymentId) {
  return async (url, res) => {
    const params = new URL(url, "http://localhost").searchParams
    const expected = new Set(["deploymentId", "limit", "cursor"])
    const seen = new Set()
    for (const [key] of params) {
      if (!expected.has(key) || seen.has(key)) return refuse(res, 400)
      seen.add(key)
    }
    if (params.get("deploymentId") !== deploymentId) return refuse(res, 404)
    const limit = params.get("limit") ?? "25"
    const cursor = params.get("cursor") ?? undefined
    if (!/^(?:[1-9]|1[0-9]|2[0-5])$/.test(limit) ||
        (cursor !== undefined && !/^[1-9][0-9]{0,3}$/.test(cursor))) return refuse(res, 400)
    try {
      const page = await reader.listResults({deploymentId, limit:Number(limit), cursor})
      res.writeHead(200, {"Content-Type":"application/json", "Cache-Control":"private, no-store"})
      res.end(JSON.stringify({...page, apiVersion:1, deploymentId, requestId:randomUUID()}))
    } catch { return refuse(res, 503) }
  }
}
