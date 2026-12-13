import { readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Escrow } from "./escrow.js";
import { REFUND_DELAY_MS, REFUND_ONLY_NOTICE, refundOnlyNotice } from "./lottery.js";
import { createHandler, instance, lovelace, noticeId, preprodIdentity, type ServerContext } from "./server.js";

// The local server without a chain: what it serves, that it builds no
// CreateDraw or PlaceOrder without the refund-only acknowledgement, that a
// provider key never reaches a client, and the Preprod identity check.

const KEY = "preprodTESTKEYnotreal0123456789";
const HOST = `${KEY}.cardano-preprod.blockfrost-m1.demeter.run`;
const webDir = join(import.meta.dirname, "..", "web");

// An escrow stand-in: the acknowledgement is checked before any of its methods run.
const fakeEscrow = (refundDelayMs: number) =>
  ({ refundDelayMs, policyId: "ab".repeat(28), scripts: { address: "addr_test1wfake" } }) as unknown as Escrow;

const failing = (what: string) => async () => {
  throw new Error(`${what} failed: GET https://${HOST}/api/v0/blocks/latest`);
};

const ctx: ServerContext = {
  mode: "preprod",
  identity: { ok: true, network: "preprod", magic: 1, detail: "test" },
  instances: [instance("canonical", fakeEscrow(REFUND_DELAY_MS)), instance("test", fakeEscrow(120_000))],
  // A provider whose every call fails with its URL in the message.
  provider: new Proxy({}, { get: (_t, name) => failing(String(name)) }) as ServerContext["provider"],
  secrets: [KEY, HOST],
  webDir,
};

let server: Server;
let base: string;
beforeAll(async () => {
  server = createServer(createHandler(ctx));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const post = (path: string, body: unknown) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const signer = { changeAddress: "addr_test1qfake", utxos: [] };

describe("the refund-only notice", () => {
  it("is the canonical text on the seven-day instance and names the delay on the test instance", async () => {
    const info = await (await fetch(`${base}/api/info`)).json();
    expect(info.refundOnly).toBe(true);
    expect(info.instances[0].notice).toBe(REFUND_ONLY_NOTICE);
    expect(info.instances[1].notice).toBe(refundOnlyNotice(120_000));
    expect(info.instances[1].notice).toMatch(/close \+ 120 seconds \(a short-delay test instance\)/);
    expect(info.instances[1].label).toMatch(/^TEST INSTANCE/);
    for (const i of info.instances) {
      expect(i.notice).toMatch(/only refunds/);
      expect(i.noticeId).toBe(noticeId(i.notice));
    }
  });

  it("CreateDraw and PlaceOrder are refused without the acknowledgement, or with another instance's", async () => {
    const other = ctx.instances[1].noticeId;
    for (const action of ["create", "order"]) {
      for (const ack of [undefined, "", other]) {
        const res = await post("/api/build", { instance: "canonical", action, signer, ack });
        expect(res.status).toBe(412);
        const body = await res.json();
        expect(body.error).toMatch(/refund-only notice/);
        expect(body.notice).toBe(REFUND_ONLY_NOTICE);
      }
    }
  });

  it("with the acknowledgement the request goes on to the builder", async () => {
    const res = await post("/api/build", {
      instance: "canonical",
      action: "create",
      signer,
      ack: ctx.instances[0].noticeId,
      closeInSeconds: 30,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/closeInSeconds/);
  });

  it("the page states it before any form", () => {
    const html = readFileSync(join(webDir, "index.html"), "utf8");
    expect(html).toContain("<title>Steel Draw");
    expect(html).toContain("<h1>Steel Draw</h1>");
    expect(html).toContain("an oracle-free prize draw on Cardano");
    expect(html.indexOf("This deployment only refunds.")).toBeGreaterThan(0);
    expect(html.indexOf("This deployment only refunds.")).toBeLessThan(html.indexOf("<form"));
    expect(html).not.toMatch(/provably fair|winner is|jackpot/i);
  });
});

describe("the provider key stays in the server", () => {
  it("no served file and no file in web/ contains it", async () => {
    for (const path of ["/", "/app.js", "/style.css", "/api/info"]) {
      const text = await (await fetch(base + path)).text();
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toContain(KEY);
      expect(text).not.toContain("demeter.run");
    }
    for (const file of readdirSync(webDir)) {
      const text = readFileSync(join(webDir, file), "utf8");
      expect(text).not.toMatch(/demeter|blockfrost|api[_-]?key|project_?id/i);
    }
  });

  it("provider errors reach the client with the key and host redacted", async () => {
    const res = await fetch(`${base}/api/draws?instance=canonical`);
    const text = await res.text();
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(KEY);
  });
});

describe("the server answers its own page only", () => {
  it("refuses another Host header and a POST that is not JSON", async () => {
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/api/info`, { headers: { host: "evil.example:80" } }, (res) => resolve(res.statusCode ?? 0));
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(421);
    const form = await fetch(`${base}/api/build`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "action=create",
    });
    expect(form.status).toBe(415);
  });

  it("serves the page with a same-origin content security policy", async () => {
    const res = await fetch(`${base}/`);
    expect(res.headers.get("content-security-policy")).toMatch(/default-src 'self'; script-src 'self'/);
    expect(await res.text()).not.toMatch(/<script>(?!<)/);
  });
});

describe("helpers", () => {
  it("Preprod identity comes from the provider's network magic", async () => {
    expect((await preprodIdentity(async () => ({ network_magic: 1 }))).ok).toBe(true);
    const preview = await preprodIdentity(async () => ({ network_magic: 2 }));
    expect(preview.ok).toBe(false);
    expect(preview.detail).toMatch(/magic 2, not Preprod's 1/);
    expect((await preprodIdentity(failing("genesis"))).ok).toBe(false);
  });

  it("ADA amounts become exact lovelace", () => {
    expect(lovelace("5", "x")).toBe(5_000_000n);
    expect(lovelace("2.5", "x")).toBe(2_500_000n);
    expect(lovelace("0.000001", "x")).toBe(1n);
    for (const bad of ["-1", "1e6", "0.0000001", "", "abc"]) expect(() => lovelace(bad, "x")).toThrow();
  });
});
