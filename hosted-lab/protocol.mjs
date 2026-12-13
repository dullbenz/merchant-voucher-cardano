import { createHash, timingSafeEqual } from "node:crypto";

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const wallet = /^[a-zA-Z0-9 _-]{1,24}$/;
const hex = n => new RegExp("^[a-f0-9]{" + n + "}$");
const field = (test, message = "Invalid action parameters.") => {
  if (!test) throw new HttpError(400, message);
};
const exact = (value, keys) =>
  value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every(k => keys.includes(k));
const boundedAda = (value, cap) =>
  typeof value === "string" && /^\d{1,3}(\.\d{1,6})?$/.test(value) && Number(value) <= cap;
export const secretOk = s => typeof s === "string" && /^[a-zA-Z0-9_-]{24,128}$/.test(s);
export const secureEquals = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length > 1024 || b.length > 1024) return false;
  const hash = x => createHash("sha256").update(x).digest();
  return timingSafeEqual(hash(a), hash(b));
};

export function acceptRoute(method, route) {
  if (typeof route !== "string" || route !== route.trim()) throw new HttpError(404, "Unknown lab route.");
  if (method === "GET" && (route === "/api/info" || route === "/api/draws?instance=test" ||
      route === "/api/wallets" || /^\/api\/tx\/[a-f0-9]{64}$/.test(route))) return;
  if (method === "POST" && (route === "/api/wallets" || route === "/api/build")) return;
  throw new HttpError(404, "This operation is not available in the hosted test lab.");
}

export function acceptWrite(route, body) {
  if (route === "/api/wallets") {
    field(exact(body, ["name"]) && typeof body.name === "string" && wallet.test(body.name.trim()));
    return { name: body.name.trim() };
  }
  const actions = {
    create: ["ticketPriceAda", "seedAda", "closeInSeconds", "ack"],
    order: ["drawId", "qty", "ack"], fill: ["drawId", "orderRef", "shardIndex"],
    cancel: ["drawId", "orderRef"], refund: ["drawId", "receipt"],
    seal: ["drawId"], closeShard: ["drawId", "index"], reclaim: ["drawId"]
  };
  const action = body?.action;
  field(typeof action === "string" && Object.hasOwn(actions, action));
  field(exact(body, ["instance", "action", "signer", ...actions[action]]) && body.instance === "test" &&
    exact(body.signer, ["devnet"]) && typeof body.signer.devnet === "string" && wallet.test(body.signer.devnet));
  if (action === "create" || action === "order") field(typeof body.ack === "string" && hex(16).test(body.ack));
  if (action !== "create") field(typeof body.drawId === "string" && hex(48).test(body.drawId));
  if (action === "create") {
    field(boundedAda(body.ticketPriceAda, 25) && Number(body.ticketPriceAda) >= 1 &&
      (body.seedAda === "" || body.seedAda === undefined || boundedAda(body.seedAda, 20)) &&
      Number.isInteger(body.closeInSeconds) && body.closeInSeconds >= 120 && body.closeInSeconds <= 900,
      "Use a price of 1–25 test ADA, seed at most 20, and a sale window of 120–900 seconds.");
  }
  if (action === "order") field(Number.isInteger(body.qty) && body.qty >= 1 && body.qty <= 4,
    "Order 1–4 test tickets at a time.");
  if (action === "fill" || action === "cancel") field(typeof body.orderRef === "string" && /^[a-f0-9]{64}#\d{1,4}$/.test(body.orderRef));
  if (action === "fill") field(body.shardIndex === 0 || body.shardIndex === 1);
  if (action === "closeShard") field(body.index === 0 || body.index === 1);
  if (action === "refund") field(typeof body.receipt === "string" && /^[a-f0-9]{64}$/.test(body.receipt));
  return body;
}

export async function readJson(req, limit = 4096) {
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? ""))) {
    throw new HttpError(415, "Use JSON.");
  }
  const declared = Number(req.headers["content-length"] ?? 0);
  if (!Number.isFinite(declared) || declared < 0 || declared > limit) throw new HttpError(413, "Request too large.");
  let text;
  if (req.body !== undefined) {
    text = Buffer.isBuffer(req.body) ? req.body.toString("utf8") :
      typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  } else {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new HttpError(413, "Request too large.");
      chunks.push(chunk);
    }
    text = Buffer.concat(chunks).toString("utf8");
  }
  if (Buffer.byteLength(text) > limit) throw new HttpError(413, "Request too large.");
  try { return JSON.parse(text); } catch { throw new HttpError(400, "Invalid JSON."); }
}

export function send(res, status, data) {
  res.statusCode = status;
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(JSON.stringify(data));
}

export async function receive(response, limit = 262144) {
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    throw new HttpError(502, "The devnet returned an unexpected response.");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new HttpError(502, "The devnet response was empty.");
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new HttpError(502, "The lab response exceeded its size limit.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {
    throw new HttpError(502, "The devnet returned invalid data.");
  }
}
