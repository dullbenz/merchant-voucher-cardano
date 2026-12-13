// After build-hosted-review.mjs. Use a local Playwright install via NODE_PATH.
// No network unless --live is supplied. The live mode reads only the public reviewer.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
const { chromium } = createRequire(import.meta.url)("playwright");
const base = "https://review.invalid";
const site = "https://seal-draw-preprod-review.vercel.app";
const record = JSON.parse(await readFile(new URL("../deployments/preprod-demo.json", import.meta.url)));
const live = process.argv.includes("--live");
const snapshot = live
  ? await (
      await fetch(site + "/api/review", { redirect: "error", signal: AbortSignal.timeout(55000) })
    ).json()
  : {
      connected: true,
      identityOk: true,
      checkedAt: Date.now(),
      identity: [
        "network magic 1 and Preprod system start",
        "pinned block 5500000",
        "protocol 11, 16,384-byte transactions, 4,310 per byte",
      ].map((name) => ({ name, ok: true })),
      record: {
        ...record,
        fixtures: record.fixtures.map((f) => ({
          ...f,
          pending: [],
          steps: f.steps.map(({ hash, label, what }) => ({
            hash,
            label,
            what,
            detail: "in block",
            status: "confirmed",
            blockTime: label === "claim" ? 1797141434 : 1797132416,
            blockHeight: label === "claim" ? 5523259 : 5522874,
          })),
        })),
      },
    };
assert.equal(snapshot.identityOk, true);
let response = snapshot,
  code = 200;
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ reducedMotion: "reduce" });
page.setDefaultTimeout(5500);
const faults = [];
page.on("pageerror", (e) => faults.push(e.message));
const paths = {
  "/": "text/html",
  "/review.js": "text/javascript",
  "/review.css": "text/css",
  "/review-inter.woff2": "font/woff2",
  "/review-barlow.woff2": "font/woff2",
};
const headers = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'",
};
await page.route("**/*", async (route) => {
  const u = new URL(route.request().url());
  if (
    u.origin !== base ||
    route.request().method() !== "GET" ||
    !(paths[u.pathname] || u.pathname === "/api/review")
  ) {
    faults.push(u.pathname);
    return route.abort();
  }
  if (u.pathname === "/api/review") return route.fulfill({ status: code, json: response });
  const file = u.pathname === "/" ? "index.html" : u.pathname.slice(1);
  return route.fulfill({
    headers,
    contentType: paths[u.pathname],
    body: await readFile(new URL("../public/" + file, import.meta.url)),
  });
});
const $ = (s) => page.locator(s);
const shot = async (name) => {
  const dir = process.env.REVIEW_SCREENSHOTS;
  if (dir)
    await page.screenshot({
      path: join(dir, "sealdraw-review-" + (live ? "live-" : "fixture-") + name + ".png"),
    });
};
try {
  await page.goto(base);
  await page.waitForFunction(() => !document.querySelector("#refresh").hasAttribute("aria-disabled"));
  assert.match(
    await $("#result").textContent(),
    /48 distinct transactions confirmed · 48 recorded outputs matched/,
  );
  assert.equal(await $(".record").count(), 48);
  for (const [label, amount] of [
    ["claim", 23],
    ["timeout-refund", 5],
  ]) {
    const block = $("#" + label);
    const item = record.fixtures.flatMap((f) => f.steps).find((r) => r.label === label);
    assert.equal(
      await block.locator("a.primary").getAttribute("href"),
      "https://preprod.cardanoscan.io/transaction/" + item.hash,
    );
    assert.equal(await block.locator("code").first().textContent(), item.outputs[0].address);
    assert.equal(item.outputs[0].lovelace, String(amount * 1000000));
    assert.match(await block.locator(".amount").textContent(), new RegExp(amount + " tADA"));
  }
  await page.evaluate(() => document.fonts.ready);
  for (const width of [1440, 768, 390, 320, 640]) {
    await page.setViewportSize({ width, height: width === 1440 ? 960 : 844 });
    const fit = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    assert(await fit(), "overflow at " + width);
    await shot(width);
    await $("#claim summary").click();
    assert(await fit(), "open detail overflow at " + width);
    await $("#claim summary").click();
    await page.evaluate(() => scrollTo(0, 0));
  }
  await page.setViewportSize({ width: 1280, height: 880 });
  await page.evaluate(() => (document.body.style.zoom = "2"));
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.evaluate(() => (document.body.style.zoom = "1"));
  await $("#refresh").focus();
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.className), "explorer primary");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  assert(await $("#claim details").evaluate((d) => d.open));
  assert.match(await $("#claim details").innerText(), /Ticket 4 is chain index 3/);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  await $("#claim .copy").last().click();
  await page.waitForFunction(() => document.querySelector("#message").textContent.endsWith("copied"));
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    record.fixtures[2].steps.find((s) => s.label === "claim").hash,
  );
  await $("#claim summary").focus();
  await page.keyboard.press("Enter");
  for (const [k, n] of [
    ["setup", 4],
    ["refund", 7],
    ["settle", 37],
    ["issues", 0],
    ["all", 48],
  ]) {
    await $("button[value=" + k + "]").focus();
    await page.keyboard.press("Space");
    assert.equal(await $(".record").count(), n);
  }
  console.log(
    live ? "Live public GET" : "Offline check",
    "48 unique rows, payout, refund, filter counts, keyboard, 200% zoom and 320/390/640/768/1440 widths",
  );
  const neutral = async () => assert.doesNotMatch(await $("body").textContent(), /provider|command.line|\bCLI\b/i);
  await neutral();
  const timing = $("#timing");
  await timing.locator("summary").focus();
  await page.keyboard.press("Enter");
  assert(await timing.evaluate((d) => d.open));
  assert.equal(await timing.locator("tbody tr").count(), 3);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 960 : 844 });
    await timing.evaluate((d) => d.scrollIntoView({ block: "start" }));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert(await timing.locator("a").isVisible());
    await shot("timing-" + width);
  }
  await timing.locator("summary").click();
  const limits = page.locator(".methods details").filter({ hasText: "Draw timing and limits" });
  await limits.locator("summary").click();
  assert.match(await limits.innerText(), /36 refusals/);
  assert(await limits.locator("a").isVisible());
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await limits.locator("summary").click();
  await page.setViewportSize({ width: 1280, height: 880 });
  await page.evaluate(() => scrollTo(0, 0));
  console.log("Timing disclosure, sample rows and historical test scope passed on desktop and mobile");
  const reload = async (change, status = 200) => {
    response = structuredClone(snapshot);
    code = status;
    change(response);
    await $("#refresh").click();
    await page.waitForFunction(() => !document.querySelector("#refresh").hasAttribute("aria-disabled"));
  };
  const none = async () => assert.equal(await $(".confirmed,.ok").count(), 0);
  await reload((d) => {
    d.checkedAt = Date.now() - 121000;
  });
  await none();
  await shot("stale");
  await reload((d) => {
    d.identity[0].ok = false;
  });
  await none();
  await reload((d) => {
    d.record.fixtures[1].steps[3].status = "mismatch";
  });
  assert.equal(await $("#claim .confirmed").count(), 1);
  assert.equal(await $("#timeout-refund .mismatch").count(), 1);
  await $("button[value=issues]").click();
  assert.equal(await $(".record").count(), 1);
  await shot("mismatch");
  await $("button[value=all]").click();
  for (const status of ["pending", "error"]) {
    await reload((d) => {
      d.record.fixtures[1].steps[3].status = status;
    });
    assert.equal(await $("#timeout-refund ." + status).count(), 1);
    const refund = $("#row-timeout-refund");
    await refund.locator("summary").click();
    assert.match(await refund.innerText(), status === "pending" ? /has not been found on Preprod/ : /Live checks unavailable/);
    await neutral();
    await refund.locator("summary").click();
  }
  for (const change of [
    (d) => d.record.fixtures[0].steps.pop(),
    (d) => {
      d.record.fixtures[0].steps[0] = d.record.fixtures[0].steps[1];
    },
    (d) => {
      d.record.sourceSha = "a".repeat(40);
    },
    (d) => {
      d.checkedAt = Date.now() + 60000;
    },
    (d) => {
      d.checkedAt = null;
    },
    (d) => {
      d.record.fixtures[0].steps[0].status = "unknown";
    },
    (d) => {
      d.record.fixtures[0].steps[0].blockHeight = null;
    },
    (d) => {
      d.record.fixtures[1].steps[3].hash = "f".repeat(64);
    },
    (d) => {
      d.connected = false;
    },
  ]) {
    await reload(change);
    await none();
  }
  for (const c of [404, 429, 503]) {
    await reload(() => {}, c);
    await none();
    assert.match(await $("#result").textContent(), /Live checks unavailable/);
    await neutral();
  }
  await shot("unavailable");
  await reload(() => {});
  assert.equal(await $(".ok").count(), 1);
  assert.deepEqual(faults, []);
  console.log(
    "Stale, identity, mismatch, pending, absent, error, malformed, duplicate, partial, wrong hash, 404/429/503 and recovery passed",
  );
} finally {
  await browser.close();
}
