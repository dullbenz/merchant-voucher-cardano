import { readFile } from "node:fs/promises";
import { reviewState } from "../dist/review.js";

const loadRecord = () => readFile(new URL("../deployments/preprod-demo.json", import.meta.url), "utf8").then(JSON.parse);
const allowed = /^(?:genesis|blocks\/5500000|epochs\/latest\/parameters|txs\/[0-9a-f]{64}(?:\/utxos)?)$/;
const cacheTtl = 60_000;
let saved, running;

export function providerReader(key, query = fetch) {
  if (!/^[a-z0-9-]{8,63}$/i.test(key)) throw Error("Preprod provider key is absent or malformed");
  const endpoint = "https://" + key + ".cardano-preprod.blockfrost-m1.demeter.run/api/v0/";
  const deadline = AbortSignal.timeout(45000);
  return async (path) => {
    if (!allowed.test(path)) throw Error("Unknown read operation");
    const result = await query(endpoint + path, { redirect: "error", signal: AbortSignal.any([deadline, AbortSignal.timeout(5000)]) });
    if (!result.ok) throw Object.assign(Error("Preprod provider error"), { status: result.status });
    return result.json();
  };
}

export default async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.statusCode = 405;
    res.end(JSON.stringify({ connected: false, reason: "This page is read-only." }));
    return;
  }
  try {
    if (!saved || saved.expires < Date.now()) {
      if (!running) {
        running = (async () => {
          const key = (process.env.DEMETER_API_KEY || "").trim();
          if (!key) return { connected: false, reason: "No hosted Preprod provider configured." };
          const data = await reviewState(providerReader(key), await loadRecord());
          if (data.connected && data.identityOk) saved = { data, expires: Date.now() + cacheTtl };
          return data;
        })().finally(() => { running = undefined; });
      }
      res.end(JSON.stringify(await running));
    } else res.end(JSON.stringify(saved.data));
  } catch {
    res.statusCode = 503;
    res.end(JSON.stringify({ connected: false, reason: "Hosted Preprod verification is temporarily unavailable." }));
  }
}
