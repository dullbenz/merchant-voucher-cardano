import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { build } from "vite";
import {
  account,
  available,
  context,
  funding,
  held,
  observed,
  orderQuote,
  other,
  reserve,
  sample,
  sampleId,
} from "./fixtures";
import { readUtxo } from "../src/cardano";
import type { Intent, Tx } from "../src/contract";

// Serve the bundle and all API traffic in memory. No server, chain or extension is contacted.
const ctx = await context();
const root = "https://seal-draw.invalid";
const result = await build({
  configFile: false,
  logLevel: "error",
  define: {
    "import.meta.env.VITE_SEALDRAW_MANIFEST_SHA256": JSON.stringify(ctx.deployment.manifestDigest),
  },
  build: { write: false },
});
assert.ok(!Array.isArray(result) && "output" in result);
const files = new Map(result.output.map((o) => ["/" + o.fileName, o.type === "asset" ? o.source : o.code]));
const screenshots = process.env.SEALDRAW_SCREENSHOTS;
const browser = await chromium.launch({ headless: true });
const errors: string[] = [];
const page = await browser.newPage({
  viewport: { width: 1366, height: 940 },
  timezoneId: "Africa/Douala",
  reducedMotion: "reduce",
});
page.setDefaultTimeout(4500);
page.on("pageerror", (e) => {
  errors.push(e.message);
  console.error(e.message);
});
let wallet = "funded",
  mode = "normal",
  status: Tx["status"] = "unknown",
  quote: Intent,
  signatures = 0,
  submissions = 0,
  approvals = 0,
  collateralCalls = 0,
  checks = 0;
const supported = { status: 200, contentType: "application/json" };
const archiveFixtures = [
  { id: "27f2f0b0052ef625876746ee713fccba338db44b5454d285", outcome: "closed-empty", issued: 0, shards: 1, amountLovelace: "0", priceLovelace: "10000000" },
  // A draw that split once: the prize is 1 ADA lower (the split reward).
  { id: "ca10272ec898d1aa9de58c04a289c2687b21fc4570c35b1b", outcome: "claimed", issued: 2, winner: 1, shards: 3,
    amountLovelace: String(BigInt(ctx.deployment.preset.seed) + 2n * 10000000n - 1000000n), priceLovelace: "10000000" },
].map((d) => ({
  ...d,
  deploymentId: ctx.deployment.id,
  resultTxHash: "11".repeat(32),
  reclaimedTxHash: "aa".repeat(32),
  confirmedAt: "2026-12-13T18:00:00.000Z",
}));
const ids = ["83fe", "addc", "cc9e", "ffe1", "baba", "aa12"].map((id) => id + "00".repeat(22));
const receiptSet = [held(ids[2], 1), held(ids[3], 2), held(ids[3], 4), held(ids[5], 3)];
const funds = [funding, ...receiptSet.map((item) => item.encoded)];
const rows = [
  sample(ctx),
  sample(ctx, "seal", ids[0], 6),
  sample(ctx, "verifying", ids[1], 4),
  sample(ctx, "refund", ids[2], 2),
  { ...sample(ctx, "claimable", ids[3], 5), winner: 1 },
  sample(ctx, "sale", ids[4], 1),
  { ...sample(ctx, "claimed", ids[5], 5), winner: 1 },
];
const getButton = (name: string) => page.getByRole("button", { name, exact: true }).first();
const getLink = (name: string) => page.getByRole("link", { name, exact: true }).first();
const see = (text: string) => page.getByText(text, { exact: false }).first().waitFor({ state: "visible" });
async function capture(label: string) {
  await page.evaluate(() => document.fonts.ready);
  if (screenshots)
    await page.screenshot({
      path: join(screenshots, label + ".png"),
      fullPage: !(await page.getByRole("dialog").count()),
    });
}
async function checkWalletSpacing() {
  const gaps = await page
    .locator(".wallet-setup:visible")
    .last()
    .evaluate((element) => {
      const boxes = [...element.children].map((item) => item.getBoundingClientRect());
      return boxes.slice(1).map((box, i) => Math.round(box.top - boxes[i].bottom));
    });
  assert.ok(gaps.length > 0 && gaps.every((gap) => gap === 16), "Wallet spacing " + gaps);
  await fit(page);
}
async function fit(p: Page) {
  const metrics = await p.evaluate(() => ({ width: innerWidth, doc: document.documentElement.scrollWidth }));
  assert.ok(metrics.width >= metrics.doc, JSON.stringify(metrics));
}
await page.exposeFunction("readMode", () => ({ wallet, mode }));
await page.exposeFunction("countCollateral", () => ++collateralCalls);
await page.exposeFunction("countEnable", () => ++approvals);
await page.exposeFunction("signCount", () => ++signatures);
await page.addInitScript(
  ({ account, funding, other, reserve, funds }) => {
    // tsx annotates nested functions with this helper when it serializes the injected script.
    Object.assign(globalThis, {
      __name(fn: unknown) {
        return fn;
      },
    });
    const w = window as unknown as {
      readMode: () => Promise<{ wallet: string; mode: string }>;
      signCount: () => Promise<void>;
      countCollateral: () => Promise<void>;
      countEnable: () => Promise<void>;
      switched?: boolean;
      cardano: unknown;
    };
    let pageAuthorized = false;
    w.cardano = {
      lace: {
        supportedExtensions: [{ cip: 142 }],
        isEnabled: async () => pageAuthorized,
        async enable(options: { extensions: { cip: number }[] }) {
          await w.countEnable();
          if ((await w.readMode()).mode === "revoked") throw { code: -3 };
          pageAuthorized = true;
          if (options.extensions[0].cip !== 142) throw Error("missing magic negotiation");
          return {
            getNetworkId: async () => ((await w.readMode()).wallet === "wrong" ? 1 : 0),
            cip142: { getNetworkMagic: async () => ((await w.readMode()).wallet === "preview" ? 2 : 1) },
            getChangeAddress: async () => {
              if ((await w.readMode()).wallet === "syncing") throw new Error("No addresses available");
              return w.switched || (await w.readMode()).wallet === "other" ? other : account;
            },
            getUnusedAddresses: async () => {
              if ((await w.readMode()).wallet === "empty") throw new Error("No addresses available");
              return [];
            },
            getUtxos: async () => {
              const { wallet } = await w.readMode();
              if (wallet === "empty") return [];
              return wallet === "receipts" ? funds : [funding];
            },
            getCollateral: async () => {
              await w.countCollateral();
              return (await w.readMode()).wallet === "receipts" ? [reserve] : [];
            },
            signTx: async (tx: string, partial: boolean) => {
              if (!partial || !tx) throw Error("wrong signature request");
              await w.signCount();
              const { mode } = await w.readMode();
              if (mode === "deny") throw { code: 2 };
              if (mode === "switch") w.switched = true;
              return "a0";
            },
          };
        },
      },
    };
  },
  { account, funding, other, reserve, funds },
);
let holdPositions: Promise<void> | undefined;
await page.route("**/*", async (route) => {
  const req = route.request();
  const url = new URL(req.url());
  if (url.origin !== root) {
    errors.push("Unexpected external request");
    return route.abort();
  }
  if (!url.pathname.startsWith("/api/v1/")) {
    const path = url.pathname === "/" ? "/index.html" : url.pathname;
    const file = files.get(path);
    if (!file) return route.fulfill({ status: 404 });
    const type = path.endsWith(".js")
      ? "text/javascript"
      : path.endsWith(".css")
        ? "text/css"
        : path.endsWith(".woff2")
          ? "font/woff2"
          : "text/html";
    return route.fulfill({ body: Buffer.from(file), contentType: type });
  }
  const path = url.pathname.slice(8);
  const json = (value: object, httpStatus = 200) =>
    route.fulfill({
      ...supported,
      status: httpStatus,
      json: {
        apiVersion: 1,
        requestId: "abc",
        deploymentId: mode === "no-deployment" ? null : ctx.deployment.id,
        ...value,
      },
    });
  if (req.method() === "POST") assert.equal(req.headers()["x-csrf-token"], ctx.csrfToken);
  if (path === "context") {
    if (mode === "offline") return route.fulfill({ status: 503, json: { code: "offline" } });
    if (mode === "disabled" || mode === "exits")
      return json({ ...ctx, service: { ...ctx.service, writeMode: mode, workerStatus: "paused" } });
    if (mode === "settings-paused")
      return json({ ...ctx, deployment: { ...ctx.deployment, settings: { ...ctx.deployment.settings!, paused: true } } });
    if (mode === "wrong-network")
      return json({ ...ctx, identity: { ...ctx.identity, network: "mainnet" } });
    if (mode === "unknown-worker")
      return json({ ...ctx, service: { ...ctx.service, workerStatus: "unknown" } });
    if (mode === "version") return json({ ...ctx, apiVersion: "v1" });
    if (mode === "no-deployment") return json({ ...ctx, deployment: null, deploymentId: null });
    if (mode === "untrusted") return json({ ...ctx, identity: { ...ctx.identity, magic: 2 } });
    if (mode === "unpinned")
      return json({ ...ctx, deployment: { ...ctx.deployment, manifestDigest: "00".repeat(32) } });
    return json({ ...ctx, tip: (await context()).tip });
  }
  if (path === "results") {
    assert.equal(req.method(), "GET");
    assert.equal(url.searchParams.get("deploymentId"), ctx.deployment.id);
    if (mode === "archive-delayed") {
      await new Promise((resolve) => setTimeout(resolve, 750));
      return json({ items: archiveFixtures, nextCursor: null, tip: ctx.tip });
    }
    if (mode === "archive-unavailable") return json({ code: "unavailable" }, 404);
    return json({
      items: /^(archive-present|mixed)$/.test(mode) ? archiveFixtures : [],
      nextCursor: null,
      tip: ctx.tip,
    });
  }
  if (path === "draws") {
    if (mode === "draw-unavailable") return json({ code:"offline" },503);
    const items = mode === "claimed-no-index" ? rows.map(d => d.phase === "claimed" ? { ...d, winner:null } : d) : rows;
    return json({ items: /^(empty|archive-)/.test(mode) ? [] : items, nextCursor: null, tip: ctx.tip });
  }
  if (path.startsWith("draws/")) return json(rows.find((d) => d.id === path.slice(6))!);
  if (path === "wallet/check") {
    if (mode === "local-read-only") return json({ error: { code: "read_only_preview" } }, 405);
    if (mode === "wallet-unavailable") return json({ code:"offline" },503);
    checks++;
    const body = req.postDataJSON();
    assert.equal(body.networkId, 0);
    assert.equal(body.magic, 1);
    if (body.utxos.length) assert.equal(body.utxos[0].valueDigest, available.valueDigest);
    const bound = body.utxos.length > 0;
    const receipts = wallet === "receipts";
    const reserved = body.collateralRefs.length > 0;
    return json({
      bindingId: bound ? "bound" : null,
      expiresAt: bound
        ? new Date(Date.now() + (mode === "expired-wallet" ? -60000 : 300000)).toISOString()
        : null,
      networkState: bound ? "verified" : "awaitingFunding",
      complete: bound,
      collateralState: reserved ? "ready" : "missing",
      matchedRefs:
        mode === "bad-ref"
          ? []
          : receipts
            ? [...funds, ...(reserved ? [reserve] : [])].map((s) => readUtxo(s).ref)
            : bound
              ? [available.ref]
              : [],
      verifiedAvailable: receipts
        ? String(100000000 + 3000000 * receiptSet.length)
        : bound
          ? "100000000"
          : "0",
      tip: ctx.tip,
    });
  }
  if (path === "wallet/positions") {
    if (req.postDataJSON().view === "history") {
      assert.equal(req.postDataJSON().bindingId,"bound");
      const selected = mode === "history-only";
      return json({
        state: "ready",
        rows: selected ? ["order-filled","receipt-refunded","draw-created"].map((kind,index)=>({
          kind, drawId: archiveFixtures[index % archiveFixtures.length].id,
          txHash:String(index+1).repeat(64), confirmedAt:"2026-12-13T23:51:49.000Z",
        })) : [],
      });
    }
    if (mode === "history-only") return json({orders:[],receipts:[],creatorDraws:[],past:[],nextCursor:null,asOf:ctx.tip.observedAt});
    if (holdPositions) await holdPositions;
    return json({
      orders:
        status === "confirmed"
          ? [
              {
                drawId: sampleId,
                holderHex: account,
                ref: quote.bodyHash + "#0",
                actions: ["fill", "cancel"],
              },
            ]
          : [],
      receipts:
        wallet === "receipts"
          ? receiptSet.map(({ drawId, ref, number, unit }) => ({
              drawId,
              ref,
              index: number - 1,
              node: 1,
              ticket: number - 1,
              unit,
              actions: drawId === ids[2] ? ["refund"] : ["claim", "burnLosing"],
            }))
          : [],
      creatorDraws: [],
      past: [],
      nextCursor: null,
      asOf: ctx.tip.observedAt,
    });
  }
  if (path === "intents") {
    assert.ok(req.headers()["idempotency-key"]);
    assert.equal(req.postDataJSON().action, "order");
    if (mode === "restricted-account") return json({ code: "wrong_account" }, 409);
    quote = orderQuote(await context(), mode === "tamper" ? { recipient: other } : {});
    return json(quote, 201);
  }
  if (path === "intents/order-preview/witness") {
    assert.equal(req.postDataJSON().bodyHash, quote.bodyHash);
    submissions++;
    return route.abort("connectionfailed");
  }
  if (path.startsWith("tx/")) {
    assert.equal(path, "tx/" + quote.bodyHash);
    return json(
      status === "confirmed"
        ? observed(quote)
        : {
            ...observed(quote),
            status,
            effects: "pending",
            validContract: null,
            inclusion: null,
            recovery: "track",
          },
    );
  }
  errors.push("Unexpected API route " + path);
  return route.abort();
});
async function open() {
  await page.goto(root + "/");
  await see("Draw 7C2B09");
}
let connectShot = false;
async function attach() {
  await getButton("Connect Lace").click();
  const dialog = page.getByRole("dialog");
  if ((await dialog.innerText()).includes("Reloading this tab")) {
    assert.match(await dialog.innerText(), /switch to it in\s+Lace first/);
    if (!connectShot) await capture("connect-dialog");
    connectShot = true;
  }
  await page.getByRole("dialog").getByRole("button", { name: "Connect Lace" }).click();
}
async function finishConnect() {
  await see("Verified available");
  await getLink("Continue").click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
}
try {
  await open();
  await capture("draws-desktop");
  assert.equal(approvals, 0);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Skip to content");
  await getButton("Connect Lace").focus();
  await page.keyboard.press("Enter");
  await page.getByRole("dialog").waitFor();
  await page.keyboard.press("Shift+Tab");
  assert.ok(await page.evaluate(() => !!document.activeElement?.closest("dialog")));
  await page.keyboard.press("Escape");
  assert.ok(await getButton("Connect Lace").evaluate((el) => document.activeElement === el));
  for (const width of [320, 390, 430, 640, 768, 1280]) {
    await page.setViewportSize({ width, height: 860 });
    await fit(page);
    if (width === 390) await capture("draws-mobile");
  }
  await getButton("Results").click();
  assert.equal(await page.getByText("Draw 7C2B09").count(), 0);
  await getButton("All draws").click();
  await getLink("Create draw").click();
  await see("What you lock");
  await see("14 tADA");
  await see("Ticket sales start after you open the draw.");
  await see("Seal window ends");
  await see("If no winner is picked within 7 days after the seal window ends");
  await capture("create-form");
  assert.equal(await page.getByText("16,777,216").count(), 0);
  assert.doesNotMatch(await page.locator("body").innerText(), /Preprod/);
  await fit(page);
  await getLink("Draws").click();
  await see("Draw 7C2B09");
  console.log("PASS navigation, focus return, filters, responsive widths and create terms");
  await getLink("Help").click();
  await see("9 min 58.38 s");
  const projection = page.locator("summary", { hasText: "How we size the delay" });
  assert.equal(await getLink("Verify the benchmark").count(), 0);
  await projection.focus();
  await page.keyboard.press("Enter");
  await see("1.56 billion squarings");
  assert.equal(
    await getLink("Verify the benchmark").getAttribute("href"),
    "https://github.com/dullbenz/merchant-voucher-cardano/blob/main/docs/vdf-timing.md",
  );
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 860 });
    await fit(page);
    if (width === 390 || width === 1280) await capture("help-timing-" + width);
  }
  await getLink("Draws").click();
  await see("Draw 7C2B09");
  console.log("PASS measured and modeled timings, keyboard disclosure and mobile layout");
  for (const target of ["wrong", "preview"]) {
    wallet = target;
    await attach();
    await see("Open the Lace user menu");
    await checkWalletSpacing();
    await page.keyboard.press("Escape");
  }
  await page.goto(root + "/#/wallet");
  await page.locator("main .wallet-setup .primary").click();
  await see("Open the Lace user menu");
  for (const width of [1280, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 960 });
    await checkWalletSpacing();
    await capture("setup-" + width);
  }
  await see("Network and the test network this site uses");
  await page.locator("main .guide summary").click();
  await checkWalletSpacing();
  await capture("setup-expanded");
  wallet = "syncing";
  await page.locator("main .wallet-setup .primary").click();
  await see("Check Receive in Lace");
  assert.equal(await page.getByText("No addresses available").count(), 0);
  assert.equal(await page.locator(".receive code").count(), 0);
  await checkWalletSpacing();
  await capture("setup-no-address");
  wallet = "empty";
  await page.locator("main .wallet-setup .primary").click();
  await see("No tADA is visible yet");
  assert.match(await page.locator(".receive code").innerText(), /^addr_test1/);
  assert.equal(signatures, 0);
  await capture("setup-faucet");
  const priorChecks = checks;
  const previousEnables = approvals;
  await page.reload();
  await see("No tADA is visible yet");
  assert.equal(approvals, previousEnables + 1);
  assert.ok(checks > priorChecks);
  assert.equal(signatures, 0);
  const marker = await page.evaluate(() => sessionStorage.getItem("seal-draw.v1.lace-session"));
  assert.match(marker ?? "", /^[0-9a-f]{64}$/);
  await getButton("Disconnect").click();
  await page.reload();
  await page.locator("main .wallet-setup .primary").waitFor();
  assert.equal(approvals, previousEnables + 1);
  for (const test of ["revoked", "other", "preview"]) {
    wallet = "empty";
    mode = "normal";
    await page.locator("main .wallet-setup .primary").click();
    await see("No tADA is visible yet");
    const before: number = approvals,
      bindings = checks;
    if (test === "revoked") mode = "revoked";
    else wallet = test;
    await page.reload();
    await page.locator("main .wallet-setup .primary").waitFor();
    assert.equal(approvals, before + 1);
    assert.equal(checks, bindings);
    assert.equal(await page.locator(".receive code").count(), 0);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("seal-draw.v1.lace-session")), null);
    if (test === "revoked") {
      await see("declined in Lace");
      await page.reload();
      await page.locator("main .wallet-setup .primary").waitFor();
      assert.equal(approvals, before + 1, "a refusal must disable subsequent attempts");
    }
    if (test === "other") await see("account or network changed");
    if (test === "preview") await see("Open the Lace user menu");
  }
  assert.equal(signatures, 0);
  wallet = "empty";
  console.log(
    "PASS authorized reload rechecks an empty wallet, disconnect, revoked consent, changed account and network",
  );
  console.log("PASS absent payment address, retry, empty optional list and unverified funding");
  await page.setViewportSize({ width: 1280, height: 860 });
  await open();
  console.log("PASS wallet spacing on page, in dialog and with mobile guidance expanded");
  wallet = "funded";
  mode = "local-read-only";
  await attach();
  await see("This read-only preview doesn’t verify balances");
  assert.equal(await page.getByText(/We couldn’t reach SealDraw|Waiting for SealDraw to check/).count(), 0);
  assert.equal(await getLink("Continue").count(), 0);
  await getButton("Disconnect").click();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  mode = "normal";
  let releasePositions!: () => void;
  holdPositions = new Promise<void>((resolve) => { releasePositions = resolve; });
  try {
    await attach();
    await see("Verified available");
    assert.equal(await getLink("Continue").isVisible(), true);
  } finally {
    holdPositions = undefined;
    releasePositions();
  }
  await getButton("Disconnect").click();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  wallet = "empty";
  await attach();
  await see("No tADA is visible yet");
  assert.match(
    (await page.getByRole("link", { name: /Open the test funds faucet/ }).getAttribute("href")) ?? "",
    /^https:\/\/docs.cardano.org\//,
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await checkWalletSpacing();
  await capture("wallet-funding");
  await fit(page);
  wallet = "funded";
  for (const [state, text] of [
    ["expired-wallet", "wallet check is out of date"],
    ["bad-ref", "funds don’t match Lace"],
  ]) {
    mode = state;
    await getButton("Check again").click();
    await see(text);
    assert.equal(await page.getByText("Verified available").count(), 0);
  }
  mode = "normal";
  await getButton("Check again").click();
  await see("Verified available");
  assert.doesNotMatch(await page.getByRole("dialog").innerText(), /collateral/i);
  await checkWalletSpacing();
  await capture("wallet-ready");
  await finishConnect();
  assert.equal(collateralCalls, 0);
  await getLink("Create draw").click();
  await getButton("Review draw").click();
  await see("This action needs 5 tADA");
  // The reason stays in the dialog the user acted from, with a retry.
  assert.match(await page.getByRole("dialog").innerText(), /Can’t continue yet[\s\S]*This action needs 5 tADA[\s\S]*Try again/);
  await capture("prepare-error-dialog");
  assert.equal(collateralCalls, 1);
  assert.equal(signatures, 0);
  await getButton("Close").click();
  assert.equal(await page.getByRole("dialog").count(), 0);
  await getLink("Draws").click();
  console.log("PASS no collateral access at setup, missing reserve explained only on script request");
  await page.getByText("Draw 7C2B09").click();
  await see("Review order");
  await fit(page);
  await capture("detail-mobile");
  await page.setViewportSize({ width: 1366, height: 890 });
  await capture("detail-desktop");
  console.log("PASS wrong network, optional magic, funding to verified wallet, mobile detail");
  mode = "restricted-account";
  await getButton("Review order").click();
  await see("Choose a separate participant wallet");
  assert.match(await page.getByRole("dialog").innerText(), /Can’t continue yet/);
  assert.equal(signatures, 0);
  await getButton("Close").click();
  mode = "tamper";
  await getButton("Review order").click();
  await see("doesn’t match");
  assert.match(await page.getByRole("dialog").innerText(), /Can’t continue yet/);
  assert.equal(signatures, 0);
  await getButton("Close").click();
  for (const target of ["deny", "switch"]) {
    mode = target;
    await getButton("Review order").click();
    await see("Sign in Lace");
    await see("0.176921 tADA");
    if (target === "deny") await capture("signing-review");
    await getButton("Sign in Lace").click();
    await see(target === "deny" ? "declined" : "account or network changed");
    await page.keyboard.press("Escape");
    assert.equal(submissions, 0);
  }
  console.log("PASS changed holder rejected, Lace cancellation, account switch after signing");
  mode = "normal";
  await open();
  await attach();
  await finishConnect();
  await page.getByText("Draw 7C2B09").click();
  await getButton("Review order").click();
  await getButton("Sign in Lace").click();
  await see("Checking submission");
  await capture("uncertain-submission");
  await page.reload();
  await page.getByRole("button", { name: "Open Lace wallet" }).waitFor();
  await see("Checking submission");
  status = "confirmed";
  await getButton("Check status").click();
  await see("The order is confirmed");
  await getLink("My tickets").click();
  await see("Awaiting fill");
  await see("SealDraw fills one order at a time");
  mode = "unknown-worker";
  await page.reload();
  await see("We can’t confirm automatic fills");
  await getButton("Fill with my wallet").waitFor();
  await getButton("Cancel unfilled order").waitFor();
  await getLink("Draws").click();
  await getLink("Create draw").waitFor();
  await page.getByText("Draw 7C2B09").click();
  await getButton("Review order").waitFor();
  await getLink("My tickets").click();
  mode = "normal";
  assert.equal(submissions, 1);
  assert.equal(signatures, 3);
  console.log("PASS original hash after timeout and reload, verified confirmation, order awaiting fill");
  mode = "history-only";
  await page.reload();
  await see("No active tickets or draws");
  const past = page.getByRole("region",{name:"Past activity",exact:true});
  await past.getByRole("heading",{name:"Order filled"}).waitFor();
  await past.getByRole("heading",{name:"Receipt refunded"}).waitFor();
  await past.getByRole("heading",{name:"Draw created"}).waitFor();
  await getLink("Activity").first().click();
  await see("Transactions tracked in this browser");
  assert.equal(await page.getByRole("heading",{name:"Receipt refunded"}).count(),0);
  mode = "normal";
  await getLink("My tickets").first().click();

  assert.equal(collateralCalls, 1, "placing or tracking a normal order must not request collateral");
  wallet = "receipts";
  await page.reload();
  await page.getByRole("button", { name: "Open Lace wallet" }).waitFor();
  await see("Ticket #4");
  assert.equal(await page.getByRole("button", { name: "Claim prize" }).count(), 1);
  assert.equal(await page.getByRole("button", { name: "Refund ticket" }).count(), 1);
  assert.equal(await page.getByRole("button", { name: "Retire receipt" }).count(), 1);
  const retiring = page.locator("section.receipt").filter({ has: getButton("Retire receipt") });
  assert.match(await retiring.innerText(), /Ticket #3/);
  await fit(page);
  await capture("my-tickets");
  await page.setViewportSize({ width: 320, height: 770 });
  await fit(page);
  await getLink("Draws").click();
  await page.getByText("Draw 83FE00").click();
  await see("Review contribution");
  await fit(page);
  await getLink("Draws").click();
  await page.getByText("Draw ADDC00").click();
  await see("Confirmed checkpoints");
  await fit(page);
  console.log("PASS held receipts, winner-only claim, losing receipt, refund, contribution, verification");
  await page.getByRole("button", { name: "Open Lace wallet" }).click();
  await getButton("Disconnect").click();
  await page.keyboard.press("Escape");
  mode = "empty";
  await page.goto(root + "/");
  await see("No open draws.");
  await getButton("Results").click();
  await see("No confirmed results");
  mode = "archive-delayed";
  await page.reload();
  await see("Loading draws…");
  assert.equal(await page.getByText("Loading draws…", { exact: true }).count(), 1);
  assert.equal(await page.getByRole("region", { name: "Open", exact: true }).count(), 0);
  assert.equal(await page.getByText("No open draws.").count(), 0);
  await see("Draw 27F2F0");
  await see("Draw CA1027");
  await see("No open draws.");
  assert.equal(await page.getByText("Loading draws…").count(), 0);
  await getButton("Results").click();
  await see("Winning ticket #2");
  assert.equal(await page.getByRole("button", { name: "Claim prize" }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "Reclaim transaction" }).count(), 2);
  await getButton("Refresh draws").click();
  await see("Refreshing results");
  assert.equal(await page.getByText("Draw CA1027").count(), 1);
  await see("Draw CA1027");
  mode = "mixed";
  await page.reload();
  await page.getByRole("region", { name: "Open", exact: true }).getByText("Draw 7C2B09").waitFor();
  await page.getByRole("region", { name: "In progress", exact: true }).getByText("Draw ADDC00").waitFor();
  await page.getByRole("region", { name: "Results", exact: true }).getByText("Draw CA1027").waitFor();
  await page.getByRole("region", { name: "Results", exact: true }).getByText("Draw 27F2F0").waitFor();
  await getButton("Open").click();
  assert.equal(await page.getByText("Draw CA1027").count(), 0);
  await getButton("Results").click();
  await see("Draw CA1027");
  assert.equal(await page.getByText("Draw 7C2B09").count(), 0);
  mode = "archive-unavailable";
  await getButton("Refresh draws").click();
  await see("Showing the last available results");
  await see("Draw CA1027");
  await page.reload();
  await getButton("Results").click();
  await see("Results unavailable");
  assert.equal(await page.getByText("No confirmed results").count(), 0);
  console.log("PASS independent results loading, archive cards, refresh preservation and API-unavailable state");
  await getLink("Create draw").waitFor();
  assert.equal(await page.getByText("draw slots").count(), 0);
  mode = "settings-paused";
  await page.reload();
  await see("Draw 7C2B09");
  assert.equal(await getLink("Create draw").count(), 0);
  for (const state of ["disabled", "exits"]) {
    mode = state;
    await page.reload();
    await see("Draw 7C2B09");
    if (state === "exits") await see("New draws and orders are paused");
    assert.equal(await getLink("Create draw").count(), 0);
    assert.doesNotMatch(await page.locator("main").innerText(), /place orders/);
    await page.getByText("Draw 7C2B09").click();
    await see("Orders are unavailable");
    assert.doesNotMatch(await page.locator("main").innerText(), /Approve an order|fill your own order/);
    await page.goto(root + "/#/create");
    await see("New draws are paused");
    assert.equal(await getButton("Review draw").count(), 0);
    await getLink("Draws").click();
  }
  console.log("PASS worker status, restricted account, paused Settings and exit-only controls");
  for (const [state, message] of [
    ["version", "versions differ"],
    ["no-deployment", "Draws aren’t open yet"],
    ["untrusted", "couldn’t verify the Cardano network"],
    ["wrong-network", "couldn’t verify the Cardano network"],
    ["unpinned", "waiting for the approved deployment digest"],
  ]) {
    mode = state;
    await page.reload();
    await see(message);
    if (state === "no-deployment") {
      assert.equal(await getLink("Create draw").count(), 0);
      wallet = "funded";
      const prior: number = collateralCalls;
      await getLink("Wallet setup").click();
      await page.locator("main .wallet-setup .primary").click();
      await see("Verified available");
      await page.reload();
      await see("Verified available");
      assert.equal(collateralCalls, prior);
      assert.doesNotMatch(
        await page.locator("main").innerText(),
        /collateral|unverified|awaiting deployment/i,
      );
      await capture("wallet-verified-mobile");
      await getButton("Disconnect").click();
      await getLink("Draws").click();
      await see("Draws aren’t open yet");
    }
    assert.equal(await page.getByRole("button", { name: "Sign in Lace" }).count(), 0);
  }
  wallet = "funded";
  mode = "claimed-no-index";
  await open();
  await see("Draw AA1200");
  await attach();
  await finishConnect();
  const connected = page.getByRole("button", { name: "Open Lace wallet" });
  const walletLabel = await connected.innerText();
  assert.match(walletLabel, /Lace/);
  mode = "draw-unavailable";
  await getButton("Refresh draws").click();
  await see("Cardano is unavailable right now");
  await connected.click();
  await see("Verified available");
  assert.equal(await connected.innerText(), walletLabel);
  mode = "wallet-unavailable";
  await getButton("Check again").click();
  await see("Last verified balance");
  assert.equal(await connected.innerText(), walletLabel);
  mode = "claimed-no-index";
  await getButton("Check again").click();
  await see("Verified available");
  await getButton("Disconnect").click();
  await page.keyboard.press("Escape");
  console.log("PASS claimed record with no ticket index, draw error isolation and transient wallet recovery");
  mode = "offline";
  await page.reload();
  await see("Draws unavailable");
  await page.evaluate(() => {
    delete window.cardano;
  });
  await getButton("Connect Lace").click();
  await see("Lace isn’t available");
  await checkWalletSpacing();
  await capture("wallet-missing");
  assert.deepEqual(errors, []);
  assert.doesNotMatch(await readFile("dist/index.html", "utf8"), /collateral/i);
  const assets = await readdir("dist/assets");
  for (const path of assets.filter((p) => p.endsWith(".js"))) {
    const js = await readFile("dist/assets/" + path, "utf8");
    assert.ok(
      !js.includes(ctx.deployment.manifestDigest) &&
        !js.includes(ctx.deployment.id) &&
        !js.includes(sampleId),
    );
  }
  console.log("PASS offline, empty, missing Lace, and release bundle excludes test manifest and data");
} catch (err) {
  console.error((await page.locator("body").innerText()).slice(0, 1400));
  throw err;
} finally {
  await browser.close();
}
