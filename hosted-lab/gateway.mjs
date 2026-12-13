import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { acceptRoute, acceptWrite, HttpError, readJson, receive, secretOk, secureEquals, send } from "./protocol.mjs";

export function makeGateway({ token, uiOrigin = "http://127.0.0.1:8787", query = fetch, now = Date.now } = {}) {
  if (!secretOk(token)) throw new Error("Set a distinct STEEL_DRAW_GATEWAY_TOKEN (24+ random URL-safe characters).");
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(uiOrigin)) throw new Error("The devnet UI must be on container-local IPv4 loopback.");
  let verifiedUntil = 0, identityCheck;
  let active = 0, writing = false, wallets = 0, mutations = 0, windowAt = 0, reads = 0, writes = 0;

  async function identity() {
    if (verifiedUntil > now()) return;
    if (!identityCheck) {
      identityCheck = (async () => {
        const res = await query(uiOrigin + "/api/info", {
          method: "GET", redirect: "error", signal: AbortSignal.timeout(5_000)
        });
        const info = await receive(res);
        if (!res.ok || info.mode !== "devnet" || info.refundOnly !== true || info.heldWallets !== true ||
            info.identity?.ok !== true || info.identity?.magic !== 42 ||
            !info.instances?.some(i => i.key === "test" && i.refundDelayMs === 120_000)) {
          throw new HttpError(503, "The interactive lab does not have a verified private test chain.");
        }
        verifiedUntil = now() + 15_000;
      })().finally(() => { identityCheck = undefined; });
    }
    await identityCheck;
  }

  return async function handle(req, res) {
    let claimed = false, claimedWrite = false;
    try {
      if (!secureEquals(req.headers.authorization, "Bearer " + token)) {
        throw new HttpError(401, "The private gateway requires authorization.");
      }
      const route = req.url ?? "";
      acceptRoute(req.method, route);
      const isWrite = req.method === "POST";
      const isWallet = isWrite && route === "/api/wallets";
      if (active >= 8 || (isWrite && writing)) throw new HttpError(429, "Lab busy. Wait for the current action.");
      if (now() - windowAt >= 60_000 || windowAt === 0) {
        windowAt = now(); reads = 0; writes = 0;
      }
      if (!isWrite && reads >= 180) throw new HttpError(429, "Lab read limit reached. Try again shortly.");
      if (isWrite && (writes >= 20 || mutations >= 160 || (isWallet && wallets >= 8))) {
        throw new HttpError(429, "Lab test budget reached. Ask the owner to reset it if needed.");
      }
      active++; claimed = true;
      let body;
      if (isWrite) {
        writing = true; claimedWrite = true; writes++;
        body = JSON.stringify(acceptWrite(route, await readJson(req)));
      } else reads++;
      await identity();
      if (isWrite) {
        mutations++;
        if (isWallet) wallets++; // Charge for attempts even when the faucet errors or times out.
      }
      const upstream = await query(uiOrigin + route, {
        method: req.method, redirect: "error", signal: AbortSignal.timeout(43_000),
        ...(body ? { body, headers: { "Content-Type": "application/json" } } : {})
      });
      const payload = await receive(upstream);
      if (route === "/api/info" && upstream.ok) {
        payload.instances = payload.instances.filter(i => i.key === "test");
      }
      if (!upstream.ok) {
        const summary = {
          400: "The test action has invalid parameters.",
          404: "That draw, receipt or wallet is not available.",
          409: "The draw or order changed. Refresh and try again.",
          412: "Acknowledge the refund-only notice first."
        }[upstream.status];
        if (summary) return send(res, upstream.status, { error: summary });
        return send(res, 502, { error: "The private devnet did not complete that action. Check confirmation before retrying." });
      }
      return send(res, upstream.status, payload);
    } catch (error) {
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      return send(res, 503, { error: "The private devnet is unavailable. For an interrupted write, check confirmation before retrying." });
    } finally {
      if (claimedWrite) writing = false;
      if (claimed) active--;
    }
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.STEEL_DRAW_GATEWAY_PORT || 18787);
  const bind = process.env.STEEL_DRAW_GATEWAY_BIND || "127.0.0.1";
  if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
      !["127.0.0.1", "0.0.0.0"].includes(bind)) throw new Error("Invalid gateway bind address or port.");
  const gateway = createServer({ requestTimeout: 15_000, headersTimeout: 8_000, maxHeaderSize: 8192 },
    makeGateway({ token: process.env.STEEL_DRAW_GATEWAY_TOKEN }));
  gateway.listen(port, bind, () => console.log("Steel Draw private gateway listening; no wallet or faucet endpoints directly exposed."));
}
