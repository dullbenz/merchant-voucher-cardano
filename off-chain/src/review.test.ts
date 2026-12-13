// The read-only reviewer view (spec/settle.md, section 12.9). Unit tests with
// a stand-in provider: no network, no key.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scriptHashToBech32 } from "@meshsdk/core-cst";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REVIEW_IDENTITY, reviewState, checkStep, type DemoRecord, type Get } from "./review.js";
import { createHandler, reviewContext } from "./server.js";
// @ts-expect-error plain ES module without type declarations
import { PREPROD_IDENTITY } from "./demo-replay.mjs";

const policy = "ab".repeat(28);
const winner = "addr_test1qwinner";
const H = (c: string) => c.repeat(64);
const record: DemoRecord = {
  network: "preprod",
  sourceSha: "9".repeat(40),
  policy,
  gate: "cd".repeat(28),
  scriptAddress: scriptHashToBech32(policy, undefined, 0),
  settings: { policy: "ef".repeat(28), name: "" },
  fixtures: [{ name: "settle", title: "Settle fixture", steps: [
    { label: "settle-create", what: "created", hash: H("a"), outputs: [{ address: scriptHashToBech32(policy, undefined, 0), lovelace: "11000000", unit: policy + "00" }] },
    { label: "claim", what: "winner paid", hash: H("b"), outputs: [{ address: winner, lovelace: "23000000" }] },
  ] }],
};

const preprod: Record<string, unknown> = {
  genesis: { network_magic: 1, system_start: 1654041600 },
  [`blocks/${REVIEW_IDENTITY.height}`]: { hash: REVIEW_IDENTITY.hash },
  "epochs/latest/parameters": { protocol_major_ver: 11, max_tx_size: 16384, coins_per_utxo_size: 4310 },
};
const chain = (extra: Record<string, unknown>): Get => async (path) => {
  const all = { ...preprod, ...extra };
  if (!(path in all)) throw Object.assign(new Error("Not Found"), { status: 404 });
  return all[path];
};
const confirmedTx = (outputs: unknown[]) => ({ tx: { valid_contract: true, block_height: 7, block_time: 1 }, utxos: { outputs } });
const onChain = (hash: string, t: { tx: unknown; utxos: unknown }) => ({ [`txs/${hash}`]: t.tx, [`txs/${hash}/utxos`]: t.utxos });
const lovelace = (q: string, unit?: string) => [{ unit: "lovelace", quantity: q }, ...(unit ? [{ unit, quantity: "1" }] : [])];

describe("reviewer view (read-only, closed Preprod demo)", () => {
  it("pins the same Preprod identity as the demo runner", () => {
    expect(REVIEW_IDENTITY).toEqual(PREPROD_IDENTITY);
  });

  it("is disconnected without a provider key and evaluates nothing", async () => {
    expect(await reviewState(undefined, record)).toMatchObject({ connected: false });
  });

  it("evaluates nothing when the provider is not Preprod", async () => {
    const s = await reviewState(chain({ genesis: { network_magic: 2, system_start: 1654041600 } }), record);
    expect(s).toMatchObject({ connected: true, identityOk: false, record: null });
  });

  it("claims nothing before a record exists, or for a malformed one", async () => {
    expect(await reviewState(chain({}), null)).toMatchObject({ identityOk: true, record: null });
    expect(await reviewState(chain({}), { ...record, scriptAddress: winner })).toMatchObject({ record: null, note: expect.stringMatching(/malformed/) });
    expect(await reviewState(chain({}), { ...record, policy: "zz" })).toMatchObject({ record: null });
  });

  it("a recorded transaction the chain does not have is pending, never confirmed", async () => {
    const s = await reviewState(chain({}), record);
    if (!s.connected || !s.record) throw new Error("expected a record");
    expect(s.record.fixtures[0].steps.map((x) => x.status)).toEqual(["pending", "pending"]);
  });

  it("confirmed needs the chain's transaction, successful scripts and every named output", async () => {
    const create = confirmedTx([{ address: record.scriptAddress, amount: lovelace("11000000", policy + "00") }]);
    const claim = confirmedTx([{ address: winner, amount: lovelace("23000000") }]);
    const s = await reviewState(chain({ ...onChain(H("a"), create), ...onChain(H("b"), claim) }), record);
    if (!s.connected || !s.record) throw new Error("expected a record");
    const steps = s.record.fixtures[0].steps;
    expect(steps.map((x) => x.status)).toEqual(["confirmed", "confirmed"]);
    expect(steps[1].link).toBe("https://preprod.cardanoscan.io/transaction/" + H("b"));
  });

  it("planned steps are shown as not yet on chain, never confirmed", async () => {
    const withPlan = { ...record, fixtures: [{ ...record.fixtures[0], pending: ["Winner's claim"] }] };
    const s = await reviewState(chain({}), withPlan);
    if (!s.connected || !s.record) throw new Error("expected a record");
    expect(s.record.fixtures[0].pending).toEqual(["Winner's claim"]);
    expect(s.record.fixtures[0].steps.every((x) => x.status !== "confirmed")).toBe(true);
    expect(await reviewState(chain({}), { ...withPlan, fixtures: [{ ...withPlan.fixtures[0], pending: [7] }] })).toMatchObject({ record: null });
  });

  it("the committed Preprod record is well-formed and its script address derives from its policy", async () => {
    const committed = JSON.parse(readFileSync(join(import.meta.dirname, "..", "deployments", "preprod-demo.json"), "utf8"));
    const s = await reviewState(chain({}), committed);
    if (!s.connected || !s.record) throw new Error("the committed record was refused");
    expect(s.record.policy).toBe(committed.policy);
  });

  it("a short payout, a missing asset or failed scripts are mismatches", async () => {
    const step = record.fixtures[0].steps;
    expect((await checkStep(chain(onChain(H("b"), confirmedTx([{ address: winner, amount: lovelace("22999999") }]))), step[1])).status).toBe("mismatch");
    expect((await checkStep(chain(onChain(H("a"), confirmedTx([{ address: record.scriptAddress, amount: lovelace("11000000") }]))), step[0])).status).toBe("mismatch");
    const failed = { tx: { valid_contract: false, block_height: 7 }, utxos: { outputs: [{ address: winner, amount: lovelace("23000000") }] } };
    expect((await checkStep(chain(onChain(H("b"), failed)), step[1])).status).toBe("mismatch");
  });
});

describe("reviewer server mode", () => {
  const KEY = "preprodTESTKEYnotreal0123456789";
  const webDir = join(import.meta.dirname, "..", "web");
  let server: Server;
  let base: string;
  beforeAll(async () => {
    // A key-shaped string and no network: every provider call fails with its URL.
    const leaky: Get = async (path) => {
      throw new Error(`GET https://${KEY}.cardano-preprod.blockfrost-m1.demeter.run/api/v0/${path} failed`);
    };
    const ctx = reviewContext(webDir, KEY, record, 0, leaky);
    server = createServer(createHandler(ctx));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("has no create, buy, build, submit or wallet route", async () => {
    for (const path of ["/api/build", "/api/submit", "/api/wallets", "/api/review"]) {
      const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status, path).toBe(405);
    }
    for (const path of ["/api/draws", "/api/wallets", "/api/tx/" + H("a"), "/app.js"]) {
      expect((await fetch(base + path)).status, path).toBe(404);
    }
  });

  it("serves the read-only page, which has no form, wallet or POST", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("<title>Steel Draw");
    expect(html).toContain("<h1>Steel Draw</h1>");
    expect(html).toContain("an oracle-free prize draw on Cardano");
    expect(html).toMatch(/Read-only/);
    const js = readFileSync(join(webDir, "review.js"), "utf8");
    for (const text of [html, js]) {
      expect(text).not.toMatch(/<form|cardano\.|enable\(|method:\s*"POST"|signTx|submitTx/);
    }
  });

  it("never sends the key or the provider host to the browser, even in provider errors", async () => {
    const body = await (await fetch(base + "/api/review")).text();
    expect(body).not.toContain(KEY);
    expect(body).not.toMatch(/demeter\.run/);
    const s = JSON.parse(body);
    if (s.connected && s.record) for (const st of s.record.fixtures[0].steps) expect(st.status).not.toBe("confirmed");
    for (const f of readdirSync(webDir)) expect(readFileSync(join(webDir, f), "utf8")).not.toContain(KEY);
  });

  it("is disconnected, not confirmed, without a key", async () => {
    const s = await reviewContext(webDir, "", record).review!();
    expect(s.connected).toBe(false);
  });
});
