import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import handler, { providerReader } from "../api/review.mjs";

function response() {
  return {
    headers: {},
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(b) {
      this.body = JSON.parse(b);
    },
    statusCode: 200,
  };
}

test("the hosted reviewer rejects writes before reading provider settings", async () => {
  const res = response();
  await handler({ method: "POST" }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, "GET");
  assert.equal(res.body.connected, false);
});

test("the hosted reader is Preprod-only, read-only and refuses unknown routes", async () => {
  let calls = 0;
  const get = providerReader("public-test-credential", async (url, init) => {
    calls++;
    assert.equal(new URL(url).hostname, "public-test-credential.cardano-preprod.blockfrost-m1.demeter.run");
    assert.equal(init.redirect, "error");
    assert.equal(init.method, undefined);
    return { ok: true, json: () => ({ network_magic: 1 }) };
  });
  await assert.rejects(get("tx/submit"), /Unknown read operation/);
  assert.equal(calls, 0);
  assert.deepEqual(await get("genesis"), { network_magic: 1 });
  assert.equal(calls, 1);
  assert.throws(() => providerReader("https://wrong.example/path"), /malformed/);
});

test("packaged index serves the existing reviewer and does not ship the interactive wallet app", async () => {
  const dir = new URL("../public/", import.meta.url);
  const page = await readFile(new URL("index.html", dir), "utf8");
  assert.match(page, /review\.js/);
  await assert.rejects(readFile(new URL("app.js", dir)), { code: "ENOENT" });
});

test("reviewer ships only read-only assets and matches the 48 recorded outputs", async () => {
  const { readdir } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const dir = new URL("../public/", import.meta.url);
  assert.deepEqual((await readdir(dir)).sort(), [
    "index.html",
    "review-barlow.woff2",
    "review-fonts.txt",
    "review-inter.woff2",
    "review.css",
    "review.js",
  ]);
  const js = await readFile(new URL("review.js", dir), "utf8");
  const data = JSON.parse(await readFile(new URL("../deployments/preprod-demo.json", import.meta.url)));
  const { sourceSha, policy, gate, scriptAddress, settings, fixtures } = data;
  const projection = [
    sourceSha,
    policy,
    gate,
    scriptAddress,
    settings.policy,
    settings.name,
    fixtures.map((f) => [f.name, f.steps.map((s) => [s.label, s.hash, s.what])]),
  ];
  assert(js.includes(createHash("sha256").update(JSON.stringify(projection)).digest("hex")));
  const rows = fixtures.flatMap((f) => f.steps);
  assert.equal(new Set(rows.map((r) => r.hash)).size, 48);
  assert.equal(rows.length, 48);
  assert(rows.every((r) => r.outputs.length === 1));
  for (const [label, amount] of [
    ["claim", "23000000"],
    ["timeout-refund", "5000000"],
  ]) {
    const row = rows.find((r) => r.label === label);
    assert.equal(row.outputs[0].lovelace, amount);
    assert(js.includes(row.hash) && js.includes(row.outputs[0].address));
  }
  assert.deepEqual(
    [...js.matchAll(/fetch\("([^"]+)"/g)].map((m) => m[1]),
    ["/api/review"],
  );
});

test("timing disclosure separates the reference runs and projection from historical checks", async () => {
  const page = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const docs = "https://github.com/dullbenz/merchant-voucher-cardano/blob/2f8ff0077d9e42238c70f9744cc33334afd0f4cf/docs/";
  assert(page.includes('href="' + docs + 'vdf-timing.md"'));
  assert(page.includes('href="' + docs + 'evidence.md#not-run-on-preprod-3"'));
  const copy = page.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.doesNotMatch(copy, /provider|command.line|\bCLI\b/i);
  assert(copy.includes("Two separate Preprod draws. Transactions were signed and confirmed. Test ADA only. Separate from the Lace pilot."));
  assert(copy.includes("using identical scripts."));
  for (const text of [
    "How we estimated ten minutes",
    "1,024 sequential squarings and 19 on-chain verification steps",
    "1,048,576 5.231 s Median of 3", "2,097,152 10.537 s 1 run", "4,194,304 20.829 s 1 run",
    "Measured on Apple Silicon", "120,000,000 squarings in 9 min 58.38 s",
    "first becomes visible at seal opening and enters the frozen draw input",
    "200,541 squarings per second", "200-byte proof verified in 4.577 ms",
    "1.296 million", "1.6 billion squarings ÷ 2.6 million per second", "615 seconds (10 min 15 s)",
    "600-second head start", "15 seconds of work", "settlement without it", "36 test attempts before submission", "48 confirmed transactions",
    "three checks on the refund draw", "Both are included in the 36 refusals",
    "early-refund check passed on the local devnet. It did not run on Preprod.",
  ]) assert(copy.includes(text), text);
  assert(copy.indexOf("200,541 squarings per second") < copy.indexOf("1.296 million"));
});
