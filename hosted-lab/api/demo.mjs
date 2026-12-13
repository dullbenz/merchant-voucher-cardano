import { createHmac, randomBytes } from "node:crypto";
import { acceptRoute, acceptWrite, HttpError, readJson, receive, secretOk, secureEquals, send } from "../protocol.mjs";

const cookieName = "__Host-steel-draw-lab";
const sessionSecs = 7_200;
const sign = (key, payload) => createHmac("sha256", key).update(payload).digest("base64url");

function sessionCookie(secret, now) {
  const payload = String(Math.floor(now / 1000) + sessionSecs) + "." + randomBytes(18).toString("base64url");
  return cookieName + "=" + payload + "." + sign(secret, payload) +
    "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + sessionSecs;
}
function signedIn(cookieHeader, secret, now) {
  const matches = String(cookieHeader ?? "").split(/;\s*/).filter(part => part.startsWith(cookieName + "="));
  if (matches.length !== 1) return false;
  const [expiry, nonce, mac, extra] = matches[0].slice(cookieName.length + 1).split(".");
  if (extra !== undefined || !/^\d{10}$/.test(expiry ?? "") || !/^[A-Za-z0-9_-]{24}$/.test(nonce ?? "") ||
      !/^[A-Za-z0-9_-]{43}$/.test(mac ?? "")) return false;
  const remaining = Number(expiry) - Math.floor(now / 1000);
  return remaining > 0 && remaining <= sessionSecs && secureEquals(mac, sign(secret, expiry + "." + nonce));
}
function origin(s) {
  const u = new URL(s);
  if (u.protocol !== "https:" || u.username || u.password || u.pathname !== "/" || u.search || u.hash) {
    throw new Error("Expected an HTTPS origin.");
  }
  return u.origin;
}

export function makeHandler({ env = process.env, query = fetch, now = Date.now } = {}) {
  return async function handler(req, res) {
    try {
      const code = env.STEEL_DRAW_DEMO_CODE;
      const cookieKey = env.STEEL_DRAW_COOKIE_KEY;
      const gatewayKey = env.STEEL_DRAW_GATEWAY_TOKEN;
      if (![code, cookieKey, gatewayKey].every(secretOk) || new Set([code, cookieKey, gatewayKey]).size !== 3) {
        throw new HttpError(503, "The private test lab has not been configured yet.");
      }
      let gateway, site;
      try { gateway = origin(env.STEEL_DRAW_GATEWAY_ORIGIN); site = origin(env.STEEL_DRAW_PUBLIC_ORIGIN); }
      catch { throw new HttpError(503, "The private test lab has not been configured yet."); }
      const path = new URL(req.url ?? "", site);
      if (path.pathname !== "/api/demo" || [...path.searchParams.keys()].join(",") !== "route") {
        throw new HttpError(404, "Unknown demo route.");
      }
      const route = path.searchParams.get("route");
      const method = req.method;
      if (method === "POST" && req.headers.origin !== site) throw new HttpError(403, "Only this site's lab may submit actions.");
      if (route === "session") {
        if (method === "POST") {
          const request = await readJson(req, 1024);
          if (!secureEquals(request?.code, code)) throw new HttpError(401, "That demo code did not match.");
          res.setHeader("Set-Cookie", sessionCookie(cookieKey, now()));
          return send(res, 200, { ready: true });
        }
        if (method !== "GET") throw new HttpError(405, "Use GET or POST.");
        if (!signedIn(req.headers.cookie, cookieKey, now())) throw new HttpError(401, "Enter the demo access code.");
        return send(res, 200, { ready: true });
      }
      if (!signedIn(req.headers.cookie, cookieKey, now())) throw new HttpError(401, "Enter the demo access code.");
      acceptRoute(method, route);
      let body;
      if (method === "POST") body = JSON.stringify(acceptWrite(route, await readJson(req)));
      const upstream = await query(gateway + route, {
        method, redirect: "error", signal: AbortSignal.timeout(50_000),
        headers: { Authorization: "Bearer " + gatewayKey, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body } : {})
      });
      return send(res, upstream.status, await receive(upstream));
    } catch (error) {
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      return send(res, 503, { error: "The private devnet is unavailable. For an interrupted write, check the transaction list before retrying." });
    }
  };
}
export default makeHandler();
