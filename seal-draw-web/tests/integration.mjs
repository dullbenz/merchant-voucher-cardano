// Local integration only. Test the actual browser bundle, HTTPS service and
// evaluated transactions. Only the extension and the network are substituted.
import assert from "node:assert/strict";
import { fork, execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { chromium } from "playwright";
import { build } from "vite";
import blake from "blakejs";
import { array, bytes, hash, readUtxo } from "../src/cardano.ts";
import { Cbor } from "@harmoniclabs/cbor";
function account() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const key = blake.blake2bHex(pub, undefined, 28);
  return { key, privateKey, pub };
}
const creator = account(),
  buyer = account();
let active = creator;
const dir = mkdtempSync(join(tmpdir(), "seal-draw-e2e-"));
let child,
  browser,
  page,
  seq = 0,
  closing = false;
const pending = new Map();
async function rpc(op, id) {
  return new Promise((resolve, reject) => {
    const n = ++seq;
    const timer = setTimeout(() => {
      pending.delete(n);
      reject(Error("Timed out waiting for " + op));
    }, 360000);
    pending.set(n, { resolve, reject, timer });
    child.send({ seq: n, op, id });
  });
}
const errors = [];
const button = (name) => page.getByRole("button", { name, exact: true }).first();
const link = (name) => page.getByRole("link", { name, exact: true }).first();
const see = async (text) => page.getByText(text, { exact: false }).first().waitFor({ state: "visible" });
const snapshot = async (label) => {
  if (process.env.SEALDRAW_SCREENSHOTS)
    await page.screenshot({
      path: join(process.env.SEALDRAW_SCREENSHOTS, "ledger-" + label + ".png"),
      fullPage: true,
    });
};
let signatures = 0,
  quote,
  network,
  loseResponse = false;
const confirmed = [];
async function act(action, name) {
  const count = signatures;
  await button(name).click();
  await button("Sign in Lace").waitFor();
  assert.equal(quote.action, action);
  const risk = page.getByText("Collateral at risk", { exact: true });
  assert.equal(await risk.count(), action === "order" ? 0 : 1);
  const hash = quote.bodyHash;
  const id = quote.expectedEffects.drawId;
  if (action === "create" && !confirmed.length) await snapshot("review");
  await button("Sign in Lace").click();
  await page.waitForURL("**/#/activity/" + hash);
  await page.getByText("Confirmed", { exact: true }).first().waitFor({ timeout: 15000 });
  assert.equal(signatures, count + 1);
  // Space actions in ledger time. Keep all HTTP quotas at their defaults.
  await advance("nextAction");
  confirmed.push(hash);
  console.log(
    "PASS",
    action,
    "ledger and HTTP confirmation",
    hash.slice(0, 10),
    "net",
    quote.walletNet,
    "fee",
    quote.feeLovelace,
  );
  return id;
}
async function openDraw(id) {
  await page.evaluate((id) => (location.hash = "#/draws/" + id), id);
  await page.waitForURL("**/#/draws/" + id);
  await page
    .locator("main h1")
    .filter({ hasText: id.slice(0, 6).toUpperCase() })
    .waitFor();
}
async function advance(op, id) {
  const time = await rpc(op, id);
  await page.clock.setFixedTime(new Date(time));
}
async function connect() {
  await button("Connect Lace").click();
  await page.getByRole("dialog").getByRole("button", { name: "Connect Lace" }).click();
  await see("Verified available");
  await link("Continue").click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
}
async function draw() {
  await link("Create draw").click();
  const id = await act("create", "Review draw");
  await openDraw(id);
  return id;
}
try {
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "key.pem",
      "-out",
      "cert.pem",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { cwd: dir, stdio: "ignore" },
  );
  child = fork("scripts/seal-draw-local/service.mjs", [dir, creator.key, buyer.key], {
    cwd: resolve("../off-chain"),
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  child.on("exit", () => {
    if (!closing)
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(Error("Local service exited"));
      }
  });
  const ready = await Promise.race([once(child, "message"), once(child, "exit")]);
  assert(ready[0]?.ready, "Local service did not start");
  child.on("message", ({ seq, result, error }) => {
    const entry = pending.get(seq);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(seq);
      if (error) entry.reject(Error(error));
      else entry.resolve(result);
    }
  });
  network = await rpc("ready");
  assert.match(network.origin, /^https:\/\/127\.0\.0\.1:\d+$/);
  await build({
    configFile: false,
    logLevel: "error",
    define: {
      "import.meta.env.VITE_SEALDRAW_MANIFEST_SHA256": JSON.stringify(network.digest),
      "import.meta.env.VITE_SEALDRAW_NETWORK": JSON.stringify("preprod"),
    },
    build: { outDir: join(dir, "web"), emptyOutDir: false },
  });
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({
    ignoreHTTPSErrors: true,
    timezoneId: "Africa/Douala",
    viewport: { width: 1280, height: 880 },
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(8500);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", async (res) => {
    const p = new URL(res.url()).pathname;
    if (p === "/api/v1/intents" && res.status() === 201) quote = await res.json();
    if (res.status() >= 400) console.warn("HTTP", res.status(), p, (await res.json().catch(() => ({}))).code);
  });
  await page.route("**/*", async (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== network.origin) {
      errors.push("external request");
      return route.abort();
    }
    // Lose one real response after the original bytes reached the ledger.
    if (loseResponse && u.pathname.endsWith("/witness")) {
      loseResponse = false;
      const res = await route.fetch();
      assert.equal(res.status(), 202);
      return route.abort("connectionfailed");
    }
    return route.continue();
  });
  await page.exposeFunction("walletKey", () => active.key);
  await page.exposeFunction("walletSnapshot", () => rpc("wallet", active.key));
  await page.exposeFunction("signLocal", (tx, partial) => {
    assert(partial);
    const [body] = array(Cbor.parse(bytes(tx), { keepRef: true }));
    const bodyHash = hash(body.subCborRef.toBuffer());
    assert.equal(bodyHash, quote.bodyHash);
    signatures++;
    return (
      "a10081825820" +
      active.pub.toString("hex") +
      "5840" +
      sign(null, Buffer.from(bodyHash, "hex"), active.privateKey).toString("hex")
    );
  });
  for (const { key } of [creator, buyer]) {
    const inputs = await rpc("wallet", key);
    assert(inputs.length >= 2 && inputs.every((u) => readUtxo(u.hex).addressHex === "60" + key));
  }
  await page.addInitScript(() => {
    const api = {
      getNetworkId: async () => 0,
      cip142: { getNetworkMagic: async () => 1 },
      getChangeAddress: async () => "60" + (await window.walletKey()),
      getUnusedAddresses: async () => [],
      getUtxos: async () => (await window.walletSnapshot()).filter((u) => !u.collateral).map((u) => u.hex),
      getCollateral: async () =>
        (await window.walletSnapshot()).filter((u) => u.collateral).map((u) => u.hex),
      signTx: (tx, partial) => window.signLocal(tx, partial),
    };
    let pageAuthorized = false;
    window.cardano = {
      lace: {
        supportedExtensions: [{ cip: 142 }],
        isEnabled: async () => pageAuthorized,
        enable: async () => {
          pageAuthorized = true;
          return api;
        },
      },
    };
  });
  await page.clock.setFixedTime(new Date(network.time));
  await page.goto(network.origin);
  await see("No open draws.");
  await connect();
  const first = await draw();
  active = buyer;
  await page.reload();
  await connect();
  await see("Review order");
  assert.equal(await page.getByText("Your draw", { exact: true }).count(), 0);
  loseResponse = true;
  await act("order", "Review order");
  assert.equal(loseResponse, false);
  await advance("fill", first);
  await openDraw(first);
  await see("Ticket #1");
  await act("order", "Review order");
  await openDraw(first);
  await act("fill", "Fill with my wallet");
  await advance("seal", first);
  await openDraw(first);
  await act("contribute", "Review contribution");
  await advance("verify", first);
  await openDraw(first);
  await see("Verifying the result");
  await snapshot("verifying");
  await advance("settle", first);
  const winner = await rpc("status", first);
  assert.equal(winner.phase, "claimable");
  assert.equal(winner.contributions.length, 1);
  assert.equal(winner.issued, 2);
  assert(winner.verification.checkpoints > 0);
  const beforeReload = signatures;
  await page.reload();
  await see("Claim prize");
  assert.equal(signatures, beforeReload);
  console.log("PASS permitted reload restores buyer, rebinds live outputs and requests no witness");
  await snapshot("winner");
  await act("claim", "Claim prize");
  await openDraw(first);
  await act("burnLosing", "Retire receipt");
  await openDraw(first);
  await see("Prize claimed");
  assert.equal(await button("Reclaim reserves").count(), 0);
  active = creator;
  await page.reload();
  await connect();
  await see("Reclaim reserves");
  console.log("PASS distinct buyer and creator accounts, only the creator sees reserve recovery");
  await act("reclaim", "Reclaim reserves");
  await link("Draws").click();
  await see("No open draws.");
  const second = await draw();
  await act("order", "Review order");
  await openDraw(second);
  await act("cancel", "Cancel unfilled order");
  await openDraw(second);
  await act("order", "Review order");
  await advance("fill", second);
  await openDraw(second);
  await see("Ticket #1");
  // Leave an unfilled order live across timeout and pot reclamation.
  await act("order", "Review order");
  await advance("refund", second);
  await openDraw(second);
  await see("Refund ticket");
  await snapshot("refund");
  await act("refund", "Refund ticket");
  await openDraw(second);
  await act("close", "Close draw");
  await openDraw(second);
  await act("reclaim", "Reclaim reserves");
  await link("My tickets").click();
  await act("cancel", "Cancel unfilled order");
  const totals = await rpc("totals");
  assert.deepEqual(totals.submissions, confirmed);
  assert.equal(new Set(confirmed).size, signatures);
  assert.deepEqual(errors, []);
  console.log(
    "PASS",
    signatures,
    "wallet signatures",
    totals.ledger,
    "ledger transactions, two draws, all 10 user actions, recovered lost response without replay",
  );
} catch (e) {
  if (page)
    console.error(
      (
        await page
          .locator("body")
          .innerText()
          .catch(() => "")
      ).slice(-1200),
    );
  throw e;
} finally {
  closing = true;
  await browser?.close();
  if (child?.connected) child.disconnect();
  rmSync(dir, { recursive: true, force: true });
}
