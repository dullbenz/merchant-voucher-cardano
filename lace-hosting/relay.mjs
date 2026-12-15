// Vercel function. The only sensitive input is a dedicated route secret.
// Never proxy client-supplied authorization, forwarding or route headers.
import { allowed, readOnly, intentKey, siteFor, upstream, receive, refuse, proof } from "./routes.mjs"

export default async function relay(req, res) {
  try {
    const origin = siteFor(req.headers.host)
    if (!origin || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) return refuse(res, 403)
    const u = new URL(req.url, origin)
    const path = u.pathname === "/api/relay" ? "/api/v1/" + u.searchParams.get("__route") : u.pathname
    // Vercel appends route captures to the query string. Only the public
    // draws filters belong in the upstream request and its MAC.
    const filters = new URLSearchParams()
    if (path === "/api/v1/draws") {
      for (const [k,v] of u.searchParams)
        if (["deploymentId","phase","cursor","limit"].includes(k)) filters.append(k,v)
    }
    if (path === "/api/v1/results") {
      const allowedFilters = ["deploymentId","cursor","limit"]
      for (const [k,v] of u.searchParams) {
        if (allowedFilters.includes(k)) {
          if (filters.has(k)) return refuse(res,400)
          filters.set(k,v)
        } else if (k !== "__route" && k !== "path") return refuse(res,400)
      }
    }
    const query = filters.toString()
    if (u.origin !== origin || !allowed(req.method,path) || u.search.length > 1500 ||
        query.length > 1024 || (req.headers.origin !== undefined && req.headers.origin !== origin)) return refuse(res, 403)
    const participant = !readOnly(req.method, path)
    if (participant && (u.searchParams.getAll("__route").length > 1 ||
        [...u.searchParams.keys()].some(k => k !== "__route" && k !== "path"))) return refuse(res,403)
    const url = path + (query ? "?" + query : "")
    // Bind every request, including a session-creating GET, to the selected host.
    const headers = { origin }
    const session = req.headers.cookie?.split(/;\s*/).find(v => /^__Host-sd_session=[a-zA-Z0-9_-]{32,90}$/.test(v))
    if (session) headers.cookie = session
    const post = req.method === "POST"
    if (post) {
      if (req.headers.origin !== origin || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) return refuse(res,403)
      if (participant) {
        const key = req.headers["idempotency-key"]
        if (!intentKey(key) || !/^__Host-sd_session=[a-zA-Z0-9_-]{43}$/.test(session ?? "") ||
            !/^[a-zA-Z0-9_-]{43}$/.test(req.headers["x-csrf-token"] ?? "")) return refuse(res,403)
        headers["idempotency-key"] = key
      }
      headers["content-type"] = "application/json"
      if (req.headers["x-csrf-token"]) headers["x-csrf-token"] = req.headers["x-csrf-token"]
    }
    let body
    try { body = post ? await receive(req) : Buffer.alloc(0) } catch { return refuse(res,413) }
    headers["x-sealdraw-route"] = proof(process.env.SEALDRAW_ROUTE_SECRET, req.method, url, headers, body)
    const r = await fetch(upstream() + url, {
      headers, method:req.method, ...(post && {body}), redirect:"error",
      cache:"no-store", signal:AbortSignal.timeout(participant ? 50000 : 12000),
    })
    if (!r.headers.get("content-type")?.startsWith("application/json")) return refuse(res,503)
    const data = await r.text()
    if (data.length > 2_000_000) return refuse(res,503)
    const h = {"Content-Type":"application/json", "Cache-Control":"private, no-store"}
    for (const name of ["set-cookie","x-csrf-token","x-request-id","retry-after"]) {
      const value = r.headers.get(name)
      if (value && (name !== "set-cookie" || value.startsWith("__Host-sd_session="))) h[name] = value
    }
    res.writeHead(r.status, h)
    res.end(data)
  } catch { return refuse(res,503) }
}
