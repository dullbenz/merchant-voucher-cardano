import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import handler, { providerReader } from "../api/review.mjs";

function response() {
  return { headers:{}, setHeader(k, v) { this.headers[k]=v; }, end(b) { this.body=JSON.parse(b); }, statusCode:200 };
}

test("the hosted reviewer rejects writes before reading provider settings", async () => {
  const res = response();
  await handler({method:"POST"}, res);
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
    return {ok:true, json: () => ({network_magic:1})};
  });
  await assert.rejects(get("tx/submit"), /Unknown read operation/);
  assert.equal(calls, 0);
  assert.deepEqual(await get("genesis"), {network_magic:1});
  assert.equal(calls, 1);
  assert.throws(() => providerReader("https://wrong.example/path"), /malformed/);
});

test("packaged index serves the existing reviewer and does not ship the interactive wallet app", async () => {
  const dir = new URL("../public/",import.meta.url);
  const page = await readFile(new URL("index.html",dir), "utf8");
  assert.match(page, /review\.js/);
  await assert.rejects(readFile(new URL("app.js",dir)), {code:"ENOENT"});
});
