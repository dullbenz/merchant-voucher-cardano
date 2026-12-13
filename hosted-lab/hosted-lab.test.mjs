import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { makeGateway } from "./gateway.mjs";
import { makeHandler } from "./api/demo.mjs";
import { assertChain } from "./start-devnet-ui.mjs";

const magic42 = { mode: "devnet", refundOnly: true, heldWallets: true, identity: { ok: true, magic: 42 },
  instances: [{ key: "canonical", refundDelayMs: 604800000 }, { key: "test", refundDelayMs: 120000 }] };
const env = {
  STEEL_DRAW_DEMO_CODE: randomBytes(24).toString("base64url"),
  STEEL_DRAW_COOKIE_KEY: randomBytes(32).toString("base64url"),
  STEEL_DRAW_GATEWAY_TOKEN: randomBytes(32).toString("base64url"),
  STEEL_DRAW_GATEWAY_ORIGIN: "https://gateway.example.test",
  STEEL_DRAW_PUBLIC_ORIGIN: "https://lab.example.test",
};
const fakeJson = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json" }
});
const held = { devnet: "buyer" };
const sample = {
  instance: "test", action: "create", signer: held,
  ticketPriceAda: "5", seedAda: "0", closeInSeconds: 300, ack: "1".repeat(16),
};

async function listen(handler, fn) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try { return await fn("http://127.0.0.1:" + server.address().port); }
  finally { server.close(); await once(server, "close"); }
}
function testPost(body, headers = {}) {
  return { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) };
}

test("gateway exposes only the short test instance and forwards normalized allowed wallet/authenticated actions", async () => {
  const calls = [];
  const gateway = makeGateway({ token: env.STEEL_DRAW_GATEWAY_TOKEN, query: async (url, init) => {
    calls.push([url, init.method, init.body && JSON.parse(init.body)]);
    if (url.endsWith("/api/info")) return fakeJson(magic42);
    return fakeJson({ ok: true });
  }});
  await listen(gateway, async u => {
    assert.equal((await fetch(u + "/api/info")).status, 401);
    assert.equal(calls.length, 0);
    const auth = { Authorization: "Bearer " + env.STEEL_DRAW_GATEWAY_TOKEN };
    const r = await fetch(u + "/api/info", { headers: auth });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).instances.map(x => x.key), ["test"]);
    const forwarded = calls.length;
    assert.equal((await fetch(u + "/api/submit", testPost({ witnessSet: "test-only" }, auth))).status, 404);
    assert.equal((await fetch(u + "/api/draws?instance=canonical", { headers: auth })).status, 404);
    assert.equal((await fetch(u + "/api/build", testPost({ ...sample, instance: "canonical" }, auth))).status, 400);
    assert.equal((await fetch(u + "/api/build", testPost({ ...sample, signer: { changeAddress: "example", utxos: [] } }, auth))).status, 400);
    assert.equal((await fetch(u + "/api/build", testPost({ ...sample, closeInSeconds: 4000 }, auth))).status, 400);
    assert.equal((await fetch(u + "/api/build", testPost({ ...sample, arbitrary: "x" }, auth))).status, 400);
    assert.equal((await fetch(u + "/api/wallets", testPost({ name: "x".repeat(4200) }, auth))).status, 413);
    assert.equal(calls.length, forwarded);
    assert.equal((await fetch(u + "/api/wallets", testPost({ name: " buyer " }, auth))).status, 200);
    assert.deepEqual(calls.at(-1)[2], {name: "buyer"});
    const order = { instance: "test", action: "order", signer: held, ack: "1".repeat(16), drawId: "a".repeat(48), qty: 2 };
    assert.equal((await fetch(u + "/api/build", testPost(sample, auth))).status, 200);
    assert.equal((await fetch(u + "/api/build", testPost(order, auth))).status, 200);
    assert.deepEqual(calls.at(-1)[2], order);
  });
});

test("gateway fails closed for non-devnet and bounds attempted faucet requests", async () => {
  const auth = { Authorization: "Bearer " + env.STEEL_DRAW_GATEWAY_TOKEN };
  let wrongWrites = 0;
  await listen(makeGateway({ token: env.STEEL_DRAW_GATEWAY_TOKEN, query: async (url, init) => {
    if (init.method === "POST") wrongWrites++;
    return fakeJson({ ...magic42, identity: { ok: true, magic: 1 } });
  }}), async u => {
    assert.equal((await fetch(u + "/api/wallets", testPost({ name: "buyer" }, auth))).status, 503);
    assert.equal(wrongWrites, 0);
  });
  let walletCalls = 0;
  await listen(makeGateway({ token: env.STEEL_DRAW_GATEWAY_TOKEN, query: async (url, init) => {
    if (init.method === "POST") { walletCalls++; return fakeJson({}, 409); }
    return fakeJson(magic42);
  }}), async u => {
    for (let i = 0; i < 8; i++) assert.equal((await fetch(u + "/api/wallets", testPost({ name: "wallet-" + i }, auth))).status, 409);
    assert.equal((await fetch(u + "/api/wallets", testPost({ name: "wallet-8" }, auth))).status, 429);
    assert.equal(walletCalls, 8);
  });
});

test("frontend login uses an HttpOnly Secure cookie, rejects other origins, and only passes its own service token upstream", async () => {
  let called = 0;
  let time = Date.now();
  const proxy = makeHandler({ env, now: () => time, query: async (url, init) => {
    called++;
    assert.equal(url, env.STEEL_DRAW_GATEWAY_ORIGIN + "/api/build");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer " + env.STEEL_DRAW_GATEWAY_TOKEN);
    assert.equal(init.headers.Cookie, undefined);
    assert.deepEqual(JSON.parse(init.body), sample);
    return fakeJson({ status: "submitted", txHash: "b".repeat(64) });
  }});
  await listen(proxy, async u => {
    const post = "/api/demo?route=" + encodeURIComponent("/api/build");
    const origin = { Origin: env.STEEL_DRAW_PUBLIC_ORIGIN };
    assert.equal((await fetch(u + post, testPost(sample, origin))).status, 401);
    assert.equal((await fetch(u + "/api/demo?route=session", testPost({ code: env.STEEL_DRAW_DEMO_CODE }, { Origin: "https://another.example.test" }))).status, 403);
    const start = await fetch(u + "/api/demo?route=session", testPost({ code: env.STEEL_DRAW_DEMO_CODE }, origin));
    assert.equal(start.status, 200);
    const fullCookie = start.headers.get("set-cookie");
    assert.match(fullCookie, /; Secure; HttpOnly; SameSite=Strict;/);
    const cookie = fullCookie.split(";")[0];
    assert.equal((await fetch(u + "/api/demo?route=session", { headers: { Cookie: cookie } })).status, 200);
    const passed = await fetch(u + post, testPost(sample, { ...origin, Cookie: cookie }));
    assert.equal(passed.status, 200);
    const responseText = await passed.text();
    assert.match(responseText, /submitted/);
    for (const secret of [env.STEEL_DRAW_DEMO_CODE, env.STEEL_DRAW_COOKIE_KEY, env.STEEL_DRAW_GATEWAY_TOKEN]) {
      assert.ok(!responseText.includes(secret));
    }
    assert.equal((await fetch(u + post, testPost(sample, { ...origin, Cookie: cookie.replace(/.$/, c => c === "Z" ? "A" : "Z") }))).status, 401);
    time += 7_201_000;
    assert.equal((await fetch(u + post, testPost(sample, { ...origin, Cookie: cookie }))).status, 401);
    assert.equal(called, 1);
  });
});

test("the local app startup guard requires magic 42 and a fresh indexer on the same genesis", async () => {
  const startTime = "2026-12-13T10:00:00Z";
  const slot = 10;
  const time = Date.parse(startTime) / 1000 + slot;
  const config = { network: "testnet", networkMagic: 42, startTime, slotLength: { milliseconds: 1000 } };
  const parameters = { now: () => time * 1000, genesis: async () => config, query: async () => fakeJson({ slot, time }) };
  await assertChain(parameters);
  await assert.rejects(assertChain({ ...parameters, genesis: async () => ({ ...config, networkMagic: 1 }) }));
  await assert.rejects(assertChain({ ...parameters, now: () => (time + 120) * 1000 }));
  await assert.rejects(assertChain({ ...parameters, query: async () => fakeJson({ slot: slot + 2, time }) }));
});
