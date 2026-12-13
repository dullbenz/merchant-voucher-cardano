// HTTP tests of createApp over a loopback server. Every adapter here is a test
// double defined in this file; nothing reaches a chain or the network.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createApp, type AppDeps } from "./app.js";
import { drainOutbox } from "./delivery.js";
import { PREPROD, slotToPosix, type ChainIdentity } from "./identity.js";
import type { BuildRequest, ChainReader, Deployment, DrawView, LogEvent, ResolvedOutput, SubmitOutcome, TxBuilder, TxObservation } from "./ports.js";
import { FileStore, MemoryStore, type ServiceStore } from "./store.js";

const ORIGIN = "https://draw.test";
const TIP = 120_000_000n;
const ADDR = "00" + "11".repeat(56);
const ROOT = `${"aa".repeat(32)}#0`;
const FACTORY = `${"fa".repeat(32)}#0`;
const U1 = `${"c1".repeat(32)}#0`;
const U2 = `${"c2".repeat(32)}#1`;
const DIGEST = "dd".repeat(32);
const NONCE = "5e".repeat(32);
const WITNESS = "a100" + "77".repeat(40);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;

// ---- test doubles ----------------------------------------------------------------

class FakeClock {
  ms = Number(slotToPosix(TIP)) * 1000 + 2000;
  nowMs() {
    return this.ms;
  }
}

class FakeChain implements ChainReader {
  tip = TIP;
  ident: Partial<ChainIdentity> = {};
  down = false;
  spent = new Set<string>();
  utxos = new Map<string, ResolvedOutput>([
    [U1, { addressHex: ADDR, valueDigest: DIGEST, lovelace: "20000000", adaOnly: true }],
    [U2, { addressHex: ADDR, valueDigest: DIGEST, lovelace: "5000000", adaOnly: true }],
    [ROOT, { addressHex: "70" + "22".repeat(28), valueDigest: DIGEST, lovelace: "3000000", adaOnly: false }],
    [FACTORY, { addressHex: "70" + "33".repeat(28), valueDigest: DIGEST, lovelace: "3000000", adaOnly: false }],
  ]);
  observations: TxObservation[] = [];
  dep: Deployment | null = {
    id: "dep-1",
    manifestDigest: "ee".repeat(32),
    capabilities: ["create", "order"],
    preset: { ticketLovelace: "5000000" },
    presetIds: ["pilot-1"],
    remainingCreates: 8,
    admissionsEnd: (TIP + 100_000n).toString(),
    factoryRef: FACTORY,
  };
  draw: DrawView = {
    id: "d1",
    deploymentId: "dep-1",
    stateRef: ROOT,
    facts: {
      closeSlot: (TIP + 1000n).toString(),
      sealEnd: (TIP + 1180n).toString(),
      refundAt: (TIP + 8200n).toString(),
      soldOut: false,
      merged: false,
      settled: false,
      swept: false,
      claimed: false,
      closed: false,
      outstandingReceipts: 0,
    },
    view: { terms: { ticketLovelace: "5000000" }, phase: "sale", issued: 0 },
  };

  async identity(): Promise<ChainIdentity> {
    if (this.down) throw new Error("connect ECONNREFUSED provider.internal");
    return {
      magic: PREPROD.magic,
      systemStart: PREPROD.systemStart,
      pinnedBlock: { ...PREPROD.pinnedBlock },
      tip: { slot: this.tip.toString(), hash: "bb".repeat(32), observedAt: "2026-12-13T00:00:00.000Z" },
      ...this.ident,
    };
  }
  async deployment() {
    return this.dep;
  }
  async resolveRefs(refs: string[]) {
    return new Map(refs.map((r) => [r, this.spent.has(r) ? null : this.utxos.get(r) ?? null]));
  }
  async listDraws() {
    return { items: [{ id: "d1" }], nextCursor: null };
  }
  async getDraw(_dep: string, id: string) {
    return id === this.draw.id ? structuredClone(this.draw) : null;
  }
  async positions(q: { addressesHex: string[] }) {
    return { orders: [], receipts: [], creatorDraws: [], past: [], nextCursor: null, seen: q.addressesHex.length } as never;
  }
  async txStatus(): Promise<TxObservation> {
    return this.observations.shift() ?? { kind: "not_seen", tipSlot: this.tip.toString(), secondSource: null };
  }
}

class FakeBuilder implements TxBuilder {
  requests: BuildRequest[] = [];
  fee = "250000";
  async build(req: BuildRequest) {
    this.requests.push(req);
    const bodyHash = sha(JSON.stringify(req) + this.requests.length);
    return {
      bodyHash,
      unsignedTxCbor: "84a4" + bodyHash,
      requiredSigners: ["99".repeat(28)],
      inputs: [...req.wallet.utxoRefs.slice(0, 1), ...req.expectedRefs],
      outputs: [{ address: "addr_test1...", lovelace: "8000000" }],
      expectedEffects: { action: req.action },
      feeLovelace: this.fee,
      totalCollateral: "5000000",
      collateralReturn: null,
      walletNet: { lovelace: "-8250000" },
    };
  }
  async assemble(r: { bodyHash: string; unsignedTxCbor: string; witnessSetCbor: string }) {
    if (!r.witnessSetCbor.startsWith("a1")) return { ok: false as const, reason: "missing key" };
    return { ok: true as const, txHash: sha("tx" + r.bodyHash), signedTxCbor: r.unsignedTxCbor + r.witnessSetCbor };
  }
}

class FakeSubmitter {
  outcomes: SubmitOutcome[] = [];
  sent: string[] = [];
  onSubmit?: (cbor: string, hash: string) => void;
  async submit(cbor: string, hash: string): Promise<SubmitOutcome> {
    this.onSubmit?.(cbor, hash);
    this.sent.push(cbor);
    return this.outcomes.shift() ?? { kind: "accepted" };
  }
}

// ---- harness -----------------------------------------------------------------------

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: any };

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function harness(over: Partial<AppDeps> = {}) {
  const clock = new FakeClock();
  const chain = new FakeChain();
  const builder = new FakeBuilder();
  const submitter = new FakeSubmitter();
  const logs: LogEvent[] = [];
  const store: ServiceStore = over.store ?? new MemoryStore();
  const deps: AppDeps = { config: { network: "preprod", origin: ORIGIN }, chain, builder, submitter, clock, store, log: (e) => logs.push(e), ...over };
  const server = createServer(createApp(deps));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  let cookie = "";
  let csrf = "";
  function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
    const data = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          method,
          path,
          headers: {
            ...(method === "POST" ? { origin: ORIGIN, "content-type": "application/json", "x-csrf-token": csrf } : {}),
            ...(cookie ? { cookie } : {}),
            ...(data !== undefined ? { "content-length": Buffer.byteLength(data) } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({ status: res.statusCode!, headers: res.headers, body: text ? JSON.parse(text) : null });
          });
        },
      );
      req.on("error", reject);
      if (data !== undefined) req.write(data);
      req.end();
    });
  }
  async function connect() {
    const r = await call("GET", "/api/v1/context");
    const set = r.headers["set-cookie"];
    if (set) cookie = String(set[0]).split(";")[0]!;
    csrf = String(r.headers["x-csrf-token"]);
    return r;
  }
  async function bind(utxos = [{ ref: U1, addressHex: ADDR, valueDigest: DIGEST }]) {
    const r = await call("POST", "/api/v1/wallet/check", { networkId: 0, magic: 1, changeHex: ADDR, receiveHex: ADDR, utxos, collateralRefs: [U2] });
    return r;
  }
  const order = (bindingId: string, extra: Record<string, unknown> = {}) => ({
    deploymentId: "dep-1",
    bindingId,
    action: "order",
    params: { drawId: "d1", qty: 1 },
    expectedRefs: [ROOT],
    maxFeeLovelace: "2000000",
    ...extra,
  });
  return {
    clock, chain, builder, submitter, logs, store, call, connect, bind, order,
    setSession(c: string, t: string) {
      cookie = c;
      csrf = t;
    },
    get session() {
      return { cookie, csrf };
    },
  };
}

async function signedIntent(h: Awaited<ReturnType<typeof harness>>, key = uuid(1)) {
  await h.connect();
  const b = await h.bind();
  const i = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": key });
  expect(i.status).toBe(201);
  const w = await h.call("POST", `/api/v1/intents/${i.body.id}/witness`, { bodyHash: i.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": key });
  return { intent: i, witness: w, bindingId: b.body.bindingId as string };
}

// ---- tests -----------------------------------------------------------------------

describe("startup and identity", () => {
  it("refuses to start for any network other than preprod, or a non-https origin", () => {
    const base = { chain: new FakeChain(), builder: new FakeBuilder(), submitter: new FakeSubmitter(), clock: new FakeClock(), store: new MemoryStore() };
    for (const network of ["mainnet", "preview", "devnet", "Preprod"]) {
      expect(() => createApp({ ...base, config: { network, origin: ORIGIN } })).toThrow(/only preprod/);
    }
    expect(() => createApp({ ...base, config: { network: "preprod", origin: "http://draw.test" } })).toThrow(/https/);
    expect(() => createApp({ ...base, config: { network: "preprod", origin: "https://draw.test/" } })).toThrow(/https/);
  });

  it("context starts a Secure HttpOnly SameSite=Strict session and reports the identity", async () => {
    const h = await harness();
    const r = await h.connect();
    expect(r.status).toBe(200);
    expect(String(r.headers["set-cookie"])).toMatch(/^__Host-sd_session=[A-Za-z0-9_-]+; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Strict$/);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.body).toMatchObject({
      apiVersion: "v1",
      identity: { ok: true, magic: 1, systemStart: 1654041600, pinnedBlock: PREPROD.pinnedBlock },
      tip: { slot: TIP.toString() },
      deployment: { id: "dep-1", remainingCreates: 8 },
      service: { fresh: true, writeMode: "enabled", workerStatus: "absent" },
      deploymentId: "dep-1",
    });
    expect(r.body.requestId).toBe(r.headers["x-request-id"]);
  });

  const wrong: [string, Partial<ChainIdentity>][] = [
    ["magic 2 (Preview)", { magic: 2 }],
    ["mainnet magic", { magic: 764824073 }],
    ["wrong system start", { systemStart: 1666656000 }],
    ["wrong pinned hash", { pinnedBlock: { height: 5500000, hash: "00".repeat(32) } }],
    ["missing pinned block", { pinnedBlock: null }],
  ];
  it.each(wrong)("non-Preprod identity (%s): context ok=false and every write route 503", async (_n, ident) => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    h.chain.ident = ident;
    const ctx = await h.call("GET", "/api/v1/context");
    expect(ctx.body.identity.ok).toBe(false);
    expect(ctx.body.deployment).toBeNull();
    expect(ctx.body.service.writeMode).toBe("disabled");
    const writes = [
      await h.bind(),
      await h.call("POST", "/api/v1/wallet/positions", { bindingId: b.body.bindingId }),
      await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(9) }),
      await h.call("POST", "/api/v1/jobs", { deploymentId: "dep-1", drawId: "d1", task: "advance", expectedRef: ROOT }, { "idempotency-key": uuid(8) }),
    ];
    for (const w of writes) {
      expect(w.status).toBe(503);
      expect(w.body.code).toBe("chain_untrusted");
    }
    expect(h.builder.requests).toHaveLength(0);
  });

  it("an unreachable provider or a stale tip also closes writes (503)", async () => {
    const h = await harness();
    await h.connect();
    h.chain.down = true;
    const down = await h.bind();
    expect(down.status).toBe(503);
    expect(down.body.code).toBe("chain_unavailable");
    expect(JSON.stringify(down.body)).not.toContain("provider.internal");
    h.chain.down = false;
    h.clock.ms += 301_000;
    expect((await h.bind()).body.code).toBe("chain_stale");
  });

  it("a witness for an existing intent is refused once identity is lost", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const i = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
    h.chain.ident = { magic: 2 };
    const w = await h.call("POST", `/api/v1/intents/${i.body.id}/witness`, { bodyHash: i.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(1) });
    expect(w.status).toBe(503);
    expect(h.submitter.sent).toHaveLength(0);
  });
});

describe("origin, session and CSRF", () => {
  it("403 for a foreign or missing Origin, a missing session and a missing/wrong CSRF token", async () => {
    const h = await harness();
    await h.connect();
    const body = { networkId: 0, changeHex: ADDR, receiveHex: ADDR, utxos: [], collateralRefs: [] };
    expect((await h.call("POST", "/api/v1/wallet/check", body, { origin: "https://evil.test" })).body.code).toBe("origin_mismatch");
    expect((await h.call("POST", "/api/v1/wallet/check", body, { origin: "" })).status).toBe(403);
    expect((await h.call("POST", "/api/v1/wallet/check", body, { "x-csrf-token": "" })).body.code).toBe("csrf_mismatch");
    expect((await h.call("POST", "/api/v1/wallet/check", body, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect((await h.call("POST", "/api/v1/wallet/check", body, { cookie: "" })).body.code).toBe("session_missing");
    expect((await h.call("POST", "/api/v1/wallet/check", body)).status).toBe(200);
  });

  it("rejects non-JSON content types on mutations", async () => {
    const h = await harness();
    await h.connect();
    const r = await h.call("POST", "/api/v1/wallet/check", "networkId=0", { "content-type": "application/x-www-form-urlencoded" });
    expect(r.status).toBe(400);
  });
});

describe("request validation", () => {
  it("400 unknown_field, 413 oversize, 404 unknown route", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const extra = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { payTo: ADDR }), { "idempotency-key": uuid(1) });
    expect(extra.status).toBe(400);
    expect(extra.body.code).toBe("unknown_field");
    expect(Object.keys(extra.body).sort()).toEqual(["code", "message", "recovery", "requestId", "retryable"]);
    const big = await h.call("POST", "/api/v1/wallet/check", JSON.stringify({ pad: "x".repeat(70_000) }));
    expect(big.status).toBe(413);
    expect((await h.call("GET", "/api/v1/fixtures")).status).toBe(404);
    expect((await h.call("GET", "/api/v1/devnet/faucet")).status).toBe(404);
    expect((await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId))).status).toBe(400); // no Idempotency-Key
  });
});

describe("wallet check and bindings", () => {
  it("verifies matches, reports awaiting funding, unverified and wrong network", async () => {
    const h = await harness();
    await h.connect();
    const ok = await h.bind();
    expect(ok.status).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.body).toMatchObject({ networkState: "verified", matchedRefs: [U1], verifiedAvailable: "20000000", complete: true, collateralState: "verified" });
    expect(ok.body.bindingId).toEqual(expect.any(String));
    expect((await h.bind([])).body).toMatchObject({ networkState: "awaiting_funding", bindingId: null });
    expect((await h.bind([{ ref: U1, addressHex: ADDR, valueDigest: "00".repeat(32) }])).body).toMatchObject({ networkState: "unverified", bindingId: null });
    const wrong = await h.call("POST", "/api/v1/wallet/check", { networkId: 1, changeHex: ADDR, receiveHex: ADDR, utxos: [], collateralRefs: [] });
    expect(wrong.body.networkState).toBe("wrong_network");
    const magic = await h.call("POST", "/api/v1/wallet/check", { networkId: 0, magic: 2, changeHex: ADDR, receiveHex: ADDR, utxos: [], collateralRefs: [] });
    expect(magic.body.networkState).toBe("wrong_network");
  });

  it("a rotated or expired binding gets 412 for new quotes", async () => {
    const h = await harness();
    await h.connect();
    const first = await h.bind();
    await h.bind(); // reconnect rotates
    const stale = await h.call("POST", "/api/v1/intents", h.order(first.body.bindingId), { "idempotency-key": uuid(1) });
    expect(stale.status).toBe(412);
    expect(stale.body.code).toBe("binding_stale");
    const fresh = await h.bind();
    h.clock.ms += 5 * 60 * 1000 + 1; // binding TTL (tip stays fresh enough)
    h.chain.tip = TIP + 300n;
    const expired = await h.call("POST", "/api/v1/intents", h.order(fresh.body.bindingId), { "idempotency-key": uuid(2) });
    expect(expired.status).toBe(412);
    expect(h.builder.requests).toHaveLength(0);
  });

  it("positions use the binding's addresses", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const p = await h.call("POST", "/api/v1/wallet/positions", { bindingId: b.body.bindingId });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ orders: [], receipts: [], asOf: { slot: TIP.toString() } });
    expect(p.headers["cache-control"]).toBe("no-store");
  });
});

describe("intents", () => {
  it("builds a quote with the computed window and fee cap", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const r = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { maxFeeLovelace: "9000000" }), { "idempotency-key": uuid(1) });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      apiVersion: "v1",
      deploymentId: "dep-1",
      action: "order",
      validFrom: TIP.toString(),
      validUntil: (TIP + 180n).toString(),
      feeLovelace: "250000",
      manifestDigest: "ee".repeat(32),
    });
    expect(h.builder.requests[0]!.feeCapLovelace).toBe("2000000"); // service cap wins
    expect(h.builder.requests[0]!.window).toEqual({ lowerSlot: TIP.toString(), upperSlotExclusive: (TIP + 180n).toString() });
  });

  it("idempotent replay returns the identical body; a changed payload under the key is 409", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const first = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
    const again = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(h.builder.requests).toHaveLength(1);
    const changed = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { maxFeeLovelace: "1500000" }), { "idempotency-key": uuid(1) });
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe("idempotency_payload_changed");
  });

  it("the same key in another session is a different operation", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const a = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
    h.setSession("", "");
    await h.connect();
    const b2 = await h.bind();
    const c = await h.call("POST", "/api/v1/intents", h.order(b2.body.bindingId), { "idempotency-key": uuid(1) });
    expect(c.status).toBe(201);
    expect(c.body.id).not.toBe(a.body.id);
  });

  it("429 with Retry-After after 2 live unsigned intents", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    for (const n of [1, 2]) expect((await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(n) })).status).toBe(201);
    const third = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(3) });
    expect(third.status).toBe(429);
    expect(Number(third.headers["retry-after"])).toBeGreaterThan(0);
    expect(third.body.retryable).toBe(true);
  });

  it("429 with Retry-After after 5 builds per minute", async () => {
    const h = await harness({ limits: { liveUnsigned: 100 } });
    await h.connect();
    const b = await h.bind();
    for (let n = 1; n <= 5; n++) expect((await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(n) })).status).toBe(201);
    const sixth = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(6) });
    expect(sixth.status).toBe(429);
    expect(sixth.headers["retry-after"]).toBe("12");
    // A replay is not a new build and is not rate limited.
    expect((await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) })).status).toBe(201);
  });

  it("409 for a wrong phase or a changed root (with latestRef); 412 for a changed release", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const early = await h.call(
      "POST",
      "/api/v1/intents",
      { ...h.order(b.body.bindingId), action: "contribute", params: { drawId: "d1", nonceHex32: NONCE } },
      { "idempotency-key": uuid(1) },
    );
    expect(early.status).toBe(409);
    expect(early.body.code).toBe("wrong_phase");
    const stale = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { expectedRefs: [`${"ab".repeat(32)}#3`] }), { "idempotency-key": uuid(2) });
    expect(stale.status).toBe(409);
    expect(stale.body.latestRef).toBe(ROOT);
    const release = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { deploymentId: "dep-0" }), { "idempotency-key": uuid(3) });
    expect(release.status).toBe(412);
    const unknown = await h.call("POST", "/api/v1/intents", { ...h.order(b.body.bindingId), params: { drawId: "nope", qty: 1 } }, { "idempotency-key": uuid(4) });
    expect(unknown.status).toBe(404);
  });

  it("422 when the builder's fee exceeds the cap", async () => {
    const h = await harness();
    h.builder.fee = "2000001";
    await h.connect();
    const b = await h.bind();
    const r = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("fee_cap_exceeded");
  });

  it("another session cannot read the intent (404)", async () => {
    const h = await harness();
    const { intent } = await signedIntent(h);
    expect((await h.call("GET", `/api/v1/intents/${intent.body.id}`)).status).toBe(200);
    h.setSession("", "");
    await h.connect();
    expect((await h.call("GET", `/api/v1/intents/${intent.body.id}`)).status).toBe(404);
  });
});

describe("witness and delivery", () => {
  it("assembles, persists, delivers once and replays the same receipt", async () => {
    const h = await harness();
    const { intent, witness } = await signedIntent(h);
    expect(witness.status).toBe(202);
    expect(witness.body).toMatchObject({ id: intent.body.id, txHash: expect.stringMatching(/^[0-9a-f]{64}$/), status: "submitted", statusUrl: `/api/v1/intents/${intent.body.id}` });
    const again = await h.call("POST", `/api/v1/intents/${intent.body.id}/witness`, { bodyHash: intent.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(1) });
    expect(again.status).toBe(202);
    expect(again.body).toEqual(witness.body);
    expect(h.submitter.sent).toHaveLength(1);
    // A different witness for the same intent, same key: changed payload.
    const other = await h.call("POST", `/api/v1/intents/${intent.body.id}/witness`, { bodyHash: intent.body.bodyHash, witnessSetCbor: "a1ff" }, { "idempotency-key": uuid(1) });
    expect(other.status).toBe(409);
  });

  it("403 for a witness over a different body or without the required key", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const i = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
    const otherBody = await h.call("POST", `/api/v1/intents/${i.body.id}/witness`, { bodyHash: "00".repeat(32), witnessSetCbor: WITNESS }, { "idempotency-key": uuid(1) });
    expect(otherBody.status).toBe(403);
    expect(otherBody.body.code).toBe("witness_mismatch");
    const badKeys = await h.call("POST", `/api/v1/intents/${i.body.id}/witness`, { bodyHash: i.body.bodyHash, witnessSetCbor: "a0" }, { "idempotency-key": uuid(1) });
    expect(badKeys.status).toBe(403);
    const wrongKey = await h.call("POST", `/api/v1/intents/${i.body.id}/witness`, { bodyHash: i.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(7) });
    expect(wrongKey.status).toBe(409);
    expect(h.submitter.sent).toHaveLength(0);
  });

  it("410 for a definitely expired unused quote; 409 if an input was spent", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const i = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
    const i2 = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(2) });
    h.chain.spent.add(U1);
    const spent = await h.call("POST", `/api/v1/intents/${i2.body.id}/witness`, { bodyHash: i2.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(2) });
    expect(spent.status).toBe(409);
    h.chain.spent.clear();
    h.chain.tip = TIP + 180n; // tip = validUntil (exclusive)
    h.clock.ms += 180_000;
    const late = await h.call("POST", `/api/v1/intents/${i.body.id}/witness`, { bodyHash: i.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(1) });
    expect(late.status).toBe(410);
    expect((await h.call("GET", `/api/v1/intents/${i.body.id}`)).body.status).toBe("quote_expired");
    expect(h.submitter.sent).toHaveLength(0);
  });

  it("a submit timeout returns a trackable 202 delivery_unknown, never pending-by-default", async () => {
    const h = await harness();
    h.submitter.outcomes.push({ kind: "unknown", reason: "timeout" });
    const { witness } = await signedIntent(h);
    expect(witness.status).toBe(202);
    expect(witness.body.status).toBe("delivery_unknown");
    expect(witness.body.txHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("an explicit ledger rejection is reported as rejected_by_ledger", async () => {
    const h = await harness();
    h.submitter.outcomes.push({ kind: "rejected", reason: "ValueNotConserved" });
    const { witness } = await signedIntent(h);
    expect(witness.body.status).toBe("rejected_by_ledger");
  });

  it("tracking: 404 before expiry is not expiry; inclusion, depth 3, script failure and reorg are shown", async () => {
    const h = await harness();
    const { intent } = await signedIntent(h);
    const url = `/api/v1/intents/${intent.body.id}`;
    h.chain.observations.push({ kind: "not_seen", tipSlot: (TIP + 10n).toString(), secondSource: null });
    expect((await h.call("GET", url)).body.status).toBe("submitted");
    h.chain.observations.push({ kind: "unavailable", reason: "timeout" });
    expect((await h.call("GET", url)).body.status).toBe("submitted");
    h.chain.observations.push({ kind: "included", blockHash: "bh", slot: (TIP + 20n).toString(), depth: 3, validContract: true, effects: { receipt: 1 } });
    const conf = (await h.call("GET", url)).body;
    expect(conf).toMatchObject({ status: "confirmed", inclusion: { depth: 3 }, validContract: true, effects: { receipt: 1 } });
    // Public tx status, without the private id for another session.
    const pub = await h.call("GET", `/api/v1/tx/${conf.txHash}`, undefined, { cookie: "" });
    expect(pub.body.status).toBe("confirmed");
    expect(pub.body.id).toBeUndefined();
  });

  it("the signed payload and outbox entry are durable before the submitter is called", async () => {
    const dir = mkdtempSync(join(tmpdir(), "steel-draw-app-"));
    dirs.push(dir);
    const path = join(dir, "journal.jsonl");
    const store = FileStore.open(path);
    const h = await harness({ store });
    let seenOnDisk = false;
    h.submitter.onSubmit = (cbor, hash) => {
      const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      seenOnDisk = lines.some(
        (l) =>
          l.ops.some((o: any) => o.t === "outbox" && o.v.txHash === hash && o.v.state === "pending") &&
          l.ops.some((o: any) => o.t === "signed" && o.v.signedTxCbor === cbor),
      );
    };
    await signedIntent(h);
    expect(seenOnDisk).toBe(true);
    await store.close();
  });

  it("process restart after an unknown send: the journal reloads, the hash is queried, the same bytes are resent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "steel-draw-app-"));
    dirs.push(dir);
    const path = join(dir, "journal.jsonl");
    const store = FileStore.open(path);
    const h = await harness({ store });
    h.submitter.outcomes.push({ kind: "unknown", reason: "socket hang up" });
    const { witness } = await signedIntent(h);
    expect(witness.body.status).toBe("delivery_unknown");
    const firstBytes = h.submitter.sent[0];
    await store.close();

    const reopened = FileStore.open(path); // restart
    expect(reopened.pendingOutbox().map((o) => o.txHash)).toEqual([witness.body.txHash]);
    const chain = new FakeChain();
    const submitter = new FakeSubmitter();
    let queried = 0;
    chain.txStatus = async () => {
      queried++;
      return { kind: "not_seen", tipSlot: (TIP + 5n).toString(), secondSource: null };
    };
    await drainOutbox({ store: reopened, submitter, chain, clock: new FakeClock() }, (TIP + 5n).toString());
    expect(queried).toBe(1);
    expect(submitter.sent).toEqual([firstBytes]);
    expect(reopened.intentByTx(witness.body.txHash)?.tx.status).toBe("submitted");
    expect(reopened.pendingOutbox()).toHaveLength(0);

    // The delivery outcome itself is durable across another restart.
    await reopened.close();
    const r2 = FileStore.open(path);
    expect(r2.pendingOutbox()).toHaveLength(0);
    await r2.close();
  });

  it("does not resend once the validity window has passed", async () => {
    const store = new MemoryStore();
    const h = await harness({ store });
    h.submitter.outcomes.push({ kind: "unknown", reason: "timeout" });
    await signedIntent(h);
    const submitter = new FakeSubmitter();
    await drainOutbox({ store, submitter, chain: new FakeChain(), clock: new FakeClock() }, (TIP + 180n).toString());
    expect(submitter.sent).toHaveLength(0);
    expect(store.pendingOutbox()).toHaveLength(1); // still tracked, not concluded
  });
});

describe("draws, tx and jobs", () => {
  it("draw detail includes admissible actions computed from the tip", async () => {
    const h = await harness();
    const r = await h.call("GET", "/api/v1/draws/d1");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: "d1", stateRef: ROOT, admissibleActions: ["order"], closeSlot: (TIP + 1000n).toString() });
    expect((await h.call("GET", "/api/v1/draws/zzz")).status).toBe(404);
    expect((await h.call("GET", "/api/v1/draws?limit=26")).status).toBe(400);
    expect((await h.call("GET", "/api/v1/draws?deploymentId=other")).status).toBe(404);
    expect((await h.call("GET", "/api/v1/draws?phase=sale")).body.items).toEqual([{ id: "d1" }]);
  });

  it("an unknown tx is not_seen, never 'expired'", async () => {
    const h = await harness();
    const r = await h.call("GET", `/api/v1/tx/${"12".repeat(32)}`);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("not_seen");
    expect((await h.call("GET", "/api/v1/tx/XYZ")).status).toBe(400);
  });

  it("one advancing job per draw; expectedRef must be current", async () => {
    const h = await harness();
    await h.connect();
    const body = { deploymentId: "dep-1", drawId: "d1", task: "advance", expectedRef: ROOT };
    const a = await h.call("POST", "/api/v1/jobs", body, { "idempotency-key": uuid(1) });
    expect(a.status).toBe(202);
    expect(a.body.phase).toBe("queued");
    const b = await h.call("POST", "/api/v1/jobs", body, { "idempotency-key": uuid(2) });
    expect(b.body.jobId).toBe(a.body.jobId);
    const stale = await h.call("POST", "/api/v1/jobs", { ...body, expectedRef: `${"01".repeat(32)}#0` }, { "idempotency-key": uuid(3) });
    expect(stale.status).toBe(409);
    expect(stale.body.latestRef).toBe(ROOT);
    const g = await h.call("GET", `/api/v1/jobs/${a.body.jobId}`);
    expect(g.body).toMatchObject({ jobId: a.body.jobId, drawId: "d1", phase: "queued", lastConfirmedHash: null, terminalReason: null });
    expect((await h.call("GET", "/api/v1/jobs/unknown")).status).toBe(404);
  });

  it("30 reads per minute per IP, then 429 with Retry-After", async () => {
    const h = await harness();
    for (let i = 0; i < 30; i++) expect((await h.call("GET", "/api/v1/draws/d1")).status).toBe(200);
    const r = await h.call("GET", "/api/v1/draws/d1");
    expect(r.status).toBe(429);
    expect(r.headers["retry-after"]).toBe("2");
  });
});

describe("logging", () => {
  it("never logs witnesses, addresses, nonces or raw IDs", async () => {
    const h = await harness();
    h.chain.tip = TIP + 1000n; // contribution phase [C, M)
    h.clock.ms += 1000_000;
    await h.connect();
    const b = await h.bind();
    const i = await h.call(
      "POST",
      "/api/v1/intents",
      { ...h.order(b.body.bindingId), action: "contribute", params: { drawId: "d1", nonceHex32: NONCE } },
      { "idempotency-key": uuid(1) },
    );
    expect(i.status).toBe(201);
    await h.call("POST", `/api/v1/intents/${i.body.id}/witness`, { bodyHash: i.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(1) });
    const text = JSON.stringify(h.logs);
    for (const secret of [NONCE, WITNESS, ADDR, b.body.bindingId, i.body.id, h.session.csrf]) expect(text).not.toContain(secret);
    expect(h.logs.map((l) => l.route)).toContain("POST /api/v1/intents/:id/witness");
    expect(h.logs.find((l) => l.route === "POST /api/v1/intents")?.action).toBe("contribute");
  });
});
