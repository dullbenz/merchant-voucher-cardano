// Run only alongside the private Yaci container, sharing loopback. Never use
// this to start a public-network deployment or source a real wallet key.
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
const offchain = fileURLToPath(new URL("../off-chain/", import.meta.url));
export const INDEXER_URL = "http://127.0.0.1:8080/api/v1/";
export const OGMIOS_URL = "ws://127.0.0.1:1337";
export const YACI_ADMIN_URL = "http://127.0.0.1:10000";
const allowedEnv = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR"];

export function shelleyGenesis() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(OGMIOS_URL);
    const finish = (value, failed) => {
      clearTimeout(wait);
      ws.close();
      if (failed) reject(new Error("Private Ogmios genesis query did not succeed."));
      else resolve(value);
    };
    const wait = setTimeout(() => finish(undefined, true), 7000);
    ws.onopen = () => ws.send(JSON.stringify({
      jsonrpc: "2.0", method: "queryNetwork/genesisConfiguration", params: { era: "shelley" }, id: 1
    }));
    ws.onerror = () => finish(undefined, true);
    ws.onmessage = ({ data }) => {
      try {
        const msg = JSON.parse(data);
        finish(msg.result, msg.id !== 1 || Boolean(msg.error));
      } catch { finish(undefined, true); }
    };
  });
}
export async function assertChain({ genesis = shelleyGenesis, query = fetch, now = Date.now } = {}) {
  const net = await genesis();
  if (net?.network !== "testnet" || net?.networkMagic !== 42 ||
      !Number.isFinite(Date.parse(net?.startTime)) || net?.slotLength?.milliseconds !== 1000) {
    throw new Error("Expected the isolated one-second-slot Yaci devnet (magic 42).");
  }
  const response = await query(INDEXER_URL + "blocks/latest", { redirect: "error", signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error("The private devnet indexer is unavailable.");
  const tip = await response.json();
  if (!Number.isSafeInteger(tip?.slot) || !Number.isSafeInteger(tip?.time) ||
      Date.parse(net.startTime) !== (tip.time - tip.slot) * 1000 ||
      Math.abs(now() - tip.time * 1000) > 60_000) {
    throw new Error("Yaci and the private indexer do not share a live genesis.");
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await assertChain();
    const inherited = Object.fromEntries(allowedEnv.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
    const child = spawn(process.execPath, ["dist/server.js"], {
      cwd: offchain,
      env: { ...inherited, INDEXER_URL, YACI_ADMIN_URL, LOTBILL_PORT: "8787",
        LOTBILL_REVIEW: "disabled", CARDANO_NETWORK: "preview", DEMETER_API_KEY: "", MNEMONIC: "",
        NO_PROXY: "127.0.0.1,localhost" },
      stdio: "inherit"
    });
    child.on("error", () => { console.error("Failed to start the private devnet app."); process.exitCode = 1; });
    child.on("exit", (code, signal) => { process.exitCode = signal ? 1 : code ?? 1; });
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
  } catch { console.error("Private devnet identity not confirmed; no app or wallets started."); process.exitCode = 1; }
}
