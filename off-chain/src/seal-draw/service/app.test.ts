// HTTP tests of createApp over a loopback server. Every adapter here is a test
// double defined in this file; nothing reaches a chain or the network.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createApp, decodePositionsCursor, encodePositionsCursor, type AppDeps } from "./app.js";
import { drainOutbox } from "./delivery.js";
import { PREPROD, slotToIso, slotToPosix, type ChainIdentity } from "./identity.js";
import { FACTORY_NAME_HEX, manifestDigest, manifestOf } from "./manifest.js";
import type { BuildRequest, BuiltIntent, ChainReader, Deployment, DrawView, LogEvent, Preset, ResolvedOutput, SubmitOutcome, TxBuilder, TxObservation } from "./ports.js";
import { FileStore, MemoryStore, type ServiceStore } from "./store.js";

const ORIGIN = "https://draw.test";
const TIP = 120_000_000n;
const ADDR = "00" + "11".repeat(56);
const ROOT = `${"aa".repeat(32)}#0`; // the pot (stateRef)
const NODE = `${"ab".repeat(32)}#1`;
const FACTORY = `${"fa".repeat(32)}#0`;
const SETTINGS = `${"5e".repeat(32)}#0`;
const SCRIPT_REF = `${"5c".repeat(32)}#0`;
const U1 = `${"c1".repeat(32)}#0`;
const U2 = `${"c2".repeat(32)}#1`;
const DIGEST = "dd".repeat(32);
const NONCE = "5e".repeat(32);
const WITNESS = "a100" + "77".repeat(40);
const DRAW = "d1".repeat(24);
const NEW_DRAW = "e2".repeat(24);
const POLICY = "ab".repeat(28);
const FACTORY_HASH = "fc".repeat(28);
const BLOCK = "b1".repeat(32);
const ALL_ACTIONS = ["create", "order", "fill", "cancel", "contribute", "claim", "refund", "close", "reclaim", "burnLosing"];
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;

const PRESET: Preset = {
  id: "1",
  price: "5000000",
  receiptAda: "3000000",
  seed: "3000000",
  potReserve: "8000000",
  rootReserve: "3000000",
  capacity: 8,
  saleSeconds: 900,
  sealSeconds: 180,
  refundSeconds: 7200,
  iterations: 1024,
};

function deployment(over: Partial<Deployment> = {}): Deployment {
  const base: Deployment = {
    id: "dep-1",
    manifestDigest: "",
    capabilities: [...ALL_ACTIONS],
    preset: PRESET,
    remainingCreates: 8,
    admissionsEnd: (TIP + 100_000n).toString(),
    factoryRef: FACTORY,
    settingsRef: SETTINGS,
    policy: POLICY,
    scriptHex: "70" + POLICY,
    factoryHex: "70" + FACTORY_HASH,
    factoryUnit: FACTORY_HASH + FACTORY_NAME_HEX,
    scriptRefs: [SCRIPT_REF],
    ...over,
  };
  return { ...base, manifestDigest: over.manifestDigest ?? manifestDigest(manifestOf(base)) };
}

// ---- test doubles ----------------------------------------------------------------

class FakeClock {
  ms = Number(slotToPosix(TIP)) * 1000 + 2000;
  nowMs() {
    return this.ms;
  }
}

const out = (addressHex: string, lovelace: string, adaOnly = true): ResolvedOutput => ({ addressHex, valueDigest: DIGEST, lovelace, adaOnly });

class FakeChain implements ChainReader {
  tip = TIP;
  ident: Partial<ChainIdentity> = {};
  down = false;
  depDown = false;
  spent = new Set<string>();
  utxos = new Map<string, ResolvedOutput>([
    [U1, out(ADDR, "20000000")],
    [U2, out(ADDR, "5000000")],
    [ROOT, out("70" + POLICY, "11000000", false)],
    [NODE, out("70" + POLICY, "3000000", false)],
    [FACTORY, out("70" + FACTORY_HASH, "3000000", false)],
    [SETTINGS, out("70" + "33".repeat(28), "3000000", false)],
    [SCRIPT_REF, out("70" + "34".repeat(28), "30000000", true)],
  ]);
  resolved: string[][] = [];
  observations: TxObservation[] = [];
  txQueries: string[] = [];
  dep: Deployment | null = deployment();
  draw: DrawView = {
    id: DRAW,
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
    view: {
      nodeRef: NODE,
      terms: PRESET,
      phase: "sale",
      issued: 0,
      prizeLovelace: "3000000",
      contributions: [],
      verification: { stage: "none", checkpoints: 0 },
    },
  };
  positionsResult: Awaited<ReturnType<ChainReader["positions"]>> = { orders: [], receipts: [], creatorDraws: [], past: [], nextCursor: null };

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
    if (this.depDown) throw new Error("reader down");
    return this.dep && structuredClone(this.dep);
  }
  async resolveRefs(refs: string[]) {
    this.resolved.push(refs);
    return new Map(refs.map((r) => [r, this.spent.has(r) ? null : this.utxos.get(r) ?? null]));
  }
  async listDraws(q: { deploymentId: string }) {
    return {
      items: [{ id: DRAW, deploymentId: q.deploymentId, stateRef: ROOT, phase: "sale", admissibleActions: ["order", "create", "contribute"] }],
      nextCursor: null,
    };
  }
  legacy: Deployment[] = [];
  async legacyDeployments() {
    return structuredClone(this.legacy);
  }
  /** A draw belongs to one release: the reader answers only under that release's policy. */
  async getDraw(dep: string, id: string) {
    return id === this.draw.id && dep === this.draw.deploymentId ? structuredClone(this.draw) : null;
  }
  /** Pages keyed by deployment ID, or "ID@cursor" for a later reader page. */
  positionsBy: Record<string, Awaited<ReturnType<ChainReader["positions"]>>> = {};
  positionQueries: { deploymentId: string | null; cursor?: string }[] = [];
  async positions(q?: { deploymentId: string | null; cursor?: string }) {
    this.positionQueries.push({ deploymentId: q?.deploymentId ?? null, ...(q?.cursor !== undefined ? { cursor: q.cursor } : {}) });
    const key = q?.deploymentId ? q.deploymentId + (q.cursor !== undefined ? "@" + q.cursor : "") : "";
    return structuredClone((key && this.positionsBy[key]) || this.positionsResult);
  }
  async txStatus(hash: string): Promise<TxObservation> {
    this.txQueries.push(hash);
    return this.observations.shift() ?? { kind: "not_seen", tipSlot: this.tip.toString(), secondSource: null };
  }
}

class FakeBuilder implements TxBuilder {
  requests: BuildRequest[] = [];
  fee = "250000";
  override?: Partial<Record<keyof BuiltIntent, unknown>>;
  async build(req: BuildRequest): Promise<BuiltIntent> {
    this.requests.push(req);
    const bodyHash = sha(JSON.stringify(req) + this.requests.length);
    const drawId = req.action === "create" ? NEW_DRAW : req.params.drawId;
    return {
      bodyHash,
      unsignedTxCbor: "84a4" + bodyHash,
      requiredSigners: ["99".repeat(28)],
      inputs: [...new Set([...req.wallet.utxoRefs.slice(0, 1), ...req.expectedRefs])],
      outputs: [{ addressHex: "70" + POLICY, lovelace: "8000000", assets: {}, datumHash: "da".repeat(32) }],
      // Extra keys are projected away by the service.
      expectedEffects: { drawId, description: req.action, executionUnits: { mem: 1 } } as never,
      feeLovelace: this.fee,
      totalCollateral: req.action === "order" ? null : "5000000",
      collateralReturn: null,
      walletNet: "-8250000",
      ...(this.override as object),
    };
  }
  async assemble(r: { bodyHash: string; unsignedTxCbor: string; witnessSetCbor: string }) {
    if (!r.witnessSetCbor.startsWith("a1")) return { ok: false as const, reason: "missing key" };
    // A Cardano transaction hash is its body hash.
    return { ok: true as const, txHash: r.bodyHash, signedTxCbor: r.unsignedTxCbor + r.witnessSetCbor };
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

type Utxo = { ref: string; addressHex: string; valueDigest: string };
const utxo = (ref: string, valueDigest = DIGEST): Utxo => ({ ref, addressHex: ADDR, valueDigest });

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
    csrf = String(r.body?.csrfToken ?? r.headers["x-csrf-token"]);
    return r;
  }
  /** One wallet-check page. Default: U1 spendable plus U2 reserved as collateral. */
  async function bind(utxos: Utxo[] = [utxo(U1), utxo(U2)], collateralRefs: string[] = [U2], extra: Record<string, unknown> = {}) {
    return call("POST", "/api/v1/wallet/check", { networkId: 0, magic: 1, changeHex: ADDR, receiveHex: ADDR, utxos, collateralRefs, ...extra });
  }
  const order = (bindingId: string, extra: Record<string, unknown> = {}) => ({
    deploymentId: "dep-1",
    bindingId,
    action: "order",
    params: { drawId: DRAW, qty: 1 },
    expectedRefs: [ROOT, NODE],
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
type H = Awaited<ReturnType<typeof harness>>;

async function signedIntent(h: H, key = uuid(1)) {
  await h.connect();
  const b = await h.bind();
  const i = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": key });
  expect(i.status).toBe(201);
  const w = await h.call("POST", `/api/v1/intents/${i.body.id}/witness`, { bodyHash: i.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": key });
  return { intent: i, witness: w, bindingId: b.body.bindingId as string };
}

const included = (depth: number, extra: Partial<Extract<TxObservation, { kind: "included" }>> = {}): TxObservation => ({
  kind: "included",
  blockHash: BLOCK,
  slot: (TIP + 20n).toString(),
  depth,
  validContract: true,
  ...extra,
});

// ---- tests -----------------------------------------------------------------------

describe("startup and identity", () => {
  it("refuses to start for any network other than preprod, a non-https origin or a malformed pin", () => {
    const base = { chain: new FakeChain(), builder: new FakeBuilder(), submitter: new FakeSubmitter(), clock: new FakeClock(), store: new MemoryStore() };
    for (const network of ["mainnet", "preview", "devnet", "Preprod"]) {
      expect(() => createApp({ ...base, config: { network, origin: ORIGIN } })).toThrow(/only preprod/);
    }
    expect(() => createApp({ ...base, config: { network: "preprod", origin: "http://draw.test" } })).toThrow(/https/);
    expect(() => createApp({ ...base, config: { network: "preprod", origin: "https://draw.test/" } })).toThrow(/https/);
    expect(() => createApp({ ...base, config: { network: "preprod", origin: ORIGIN, manifestDigest: "XYZ" } })).toThrow(/manifestDigest/);
  });

  it("context starts a Secure HttpOnly SameSite=Strict session and returns the v1 Context", async () => {
    const h = await harness();
    const r = await h.connect();
    expect(r.status).toBe(200);
    expect(String(r.headers["set-cookie"])).toMatch(/^__Host-sd_session=[A-Za-z0-9_-]+; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Strict$/);
    expect(r.headers["cache-control"]).toBe("no-store");
    const dep = h.chain.dep!;
    expect(r.body).toEqual({
      apiVersion: 1,
      requestId: r.headers["x-request-id"],
      deploymentId: "dep-1",
      csrfToken: r.headers["x-csrf-token"],
      identity: { ok: true, magic: 1, systemStart: 1654041600, pinnedBlock: PREPROD.pinnedBlock.hash },
      tip: { slot: TIP.toString(), hash: "bb".repeat(32), observedAt: "2026-12-13T00:00:00.000Z" },
      deployment: {
        id: "dep-1",
        policy: POLICY,
        scriptHex: "70" + POLICY,
        factoryHex: "70" + FACTORY_HASH,
        factoryUnit: FACTORY_HASH + FACTORY_NAME_HEX,
        scriptRefs: [SCRIPT_REF],
        preset: PRESET,
        manifestDigest: dep.manifestDigest,
        capabilities: ALL_ACTIONS,
        remainingCreates: 8,
        admissionsEnd: slotToIso(TIP + 100_000n),
        factoryRef: FACTORY,
        factoryMode: "counted",
        settingsRef: SETTINGS,
      },
      service: { fresh: true, writeMode: "open", workerStatus: "unknown" },
    });
    // The CSRF token is stable for the session.
    expect((await h.connect()).body.csrfToken).toBe(r.body.csrfToken);
  });

  it("the manifest digest is SHA-256 of compact, recursively key-sorted JSON of the Manifest", async () => {
    const h = await harness();
    const r = await h.connect();
    const d = r.body.deployment;
    const sorted = (v: any): any =>
      Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
    const m = { id: d.id, policy: d.policy, scriptHex: d.scriptHex, factoryHex: d.factoryHex, factoryUnit: d.factoryUnit, scriptRefs: d.scriptRefs, preset: d.preset };
    expect(sha(JSON.stringify(sorted(m)))).toBe(d.manifestDigest);
    expect(Buffer.from(FACTORY_NAME_HEX, "hex").toString("utf8")).toBe("SEALDRAW/v1/factory");
  });

  it("a deployment that fails the manifest checks, or the release pin, is not served", async () => {
    const bad: [string, Deployment][] = [
      ["digest mismatch", deployment({ manifestDigest: "00".repeat(32) })],
      ["scriptHex not 70+policy", deployment({ scriptHex: "71" + POLICY })],
      ["wrong factory unit", deployment({ factoryUnit: FACTORY_HASH + "00" })],
      ["two script refs", deployment({ scriptRefs: [SCRIPT_REF, ROOT] })],
      ["legacy preset", deployment({ preset: { ...PRESET, priceLovelace: "5000000" } as never })],
      ["string capacity", deployment({ preset: { ...PRESET, capacity: "8" } as never })],
    ];
    for (const [name, dep] of bad) {
      const h = await harness();
      h.chain.dep = dep;
      const r = await h.connect();
      expect(r.body.deployment, name).toBeNull();
      expect(r.body.deploymentId, name).toBeNull();
      expect(r.body.service.writeMode, name).toBe("disabled");
    }
    const pinned = await harness({ config: { network: "preprod", origin: ORIGIN, manifestDigest: "11".repeat(32) } });
    expect((await pinned.connect()).body.deployment).toBeNull();
    const good = await harness({ config: { network: "preprod", origin: ORIGIN, manifestDigest: deployment().manifestDigest } });
    expect((await good.connect()).body.deployment.id).toBe("dep-1");
  });

  it("supplies only known actions; create needs a Settings ref; writeMode and workerStatus use v1 values", async () => {
    const h = await harness({ writeMode: () => "exits", workerStatus: () => "running" });
    h.chain.dep = deployment({ capabilities: ["order", "claim", "merge", "nonsense"], settingsRef: null });
    let r = await h.connect();
    expect(r.body.deployment.capabilities).toEqual(["order", "claim"]);
    expect(r.body.deployment.settingsRef).toBeUndefined();
    expect(r.body.service).toEqual({ fresh: true, writeMode: "exits", workerStatus: "online" });
    const p = await harness({ workerStatus: () => "paused" });
    expect((await p.connect()).body.service.workerStatus).toBe("paused");
    h.chain.dep = deployment();
    h.clock.ms += 301_000; // stale tip
    r = await h.connect();
    expect(r.body.service).toMatchObject({ fresh: false, writeMode: "disabled" });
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
    expect(typeof ctx.body.identity.pinnedBlock).toBe("string");
    expect(ctx.body.deployment).toBeNull();
    expect(ctx.body.deploymentId).toBeNull();
    expect(ctx.body.service.writeMode).toBe("disabled");
    const writes = [
      await h.bind(),
      await h.call("POST", "/api/v1/wallet/positions", { bindingId: b.body.bindingId }),
      await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(9) }),
      await h.call("POST", "/api/v1/jobs", { deploymentId: "dep-1", drawId: DRAW, task: "advance", expectedRef: ROOT }, { "idempotency-key": uuid(8) }),
    ];
    for (const w of writes) {
      expect(w.status).toBe(503);
      expect(w.body.code).toBe("chain_untrusted");
    }
    expect(h.builder.requests).toHaveLength(0);
  });

  it("an unreachable provider or a stale tip also closes writes (503); context itself is a 503 envelope", async () => {
    const h = await harness();
    await h.connect();
    h.chain.down = true;
    const down = await h.bind();
    expect(down.status).toBe(503);
    expect(down.body.code).toBe("chain_unavailable");
    expect(JSON.stringify(down.body)).not.toContain("provider.internal");
    const ctx = await h.call("GET", "/api/v1/context");
    expect(ctx.status).toBe(503);
    expect(ctx.body).toMatchObject({ apiVersion: 1, deploymentId: null, code: "chain_unavailable" });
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

describe("request validation and the error envelope", () => {
  it("400 unknown_field, 413 oversize, 404 unknown route; every error carries apiVersion 1 and deploymentId", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const extra = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { payTo: ADDR }), { "idempotency-key": uuid(1) });
    expect(extra.status).toBe(400);
    expect(extra.body.code).toBe("unknown_field");
    expect(Object.keys(extra.body).sort()).toEqual(["apiVersion", "code", "deploymentId", "message", "recovery", "requestId", "retryable"]);
    expect(extra.body).toMatchObject({ apiVersion: 1, deploymentId: null });
    const big = await h.call("POST", "/api/v1/wallet/check", JSON.stringify({ pad: "x".repeat(70_000) }));
    expect(big.status).toBe(413);
    expect(big.body.apiVersion).toBe(1);
    expect((await h.call("GET", "/api/v1/fixtures")).status).toBe(404);
    expect((await h.call("GET", "/api/v1/devnet/faucet")).status).toBe(404);
    expect((await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId))).status).toBe(400); // no Idempotency-Key
    // Once the route knows the deployment, the error names it.
    const phase = await h.call("POST", "/api/v1/intents", { ...h.order(b.body.bindingId), action: "contribute", params: { drawId: DRAW, nonceHex32: NONCE } }, { "idempotency-key": uuid(2) });
    expect(phase.body).toMatchObject({ apiVersion: 1, deploymentId: "dep-1", code: "wrong_phase" });
  });
});

describe("wallet check and bindings", () => {
  it("verifies a complete snapshot; collateral is excluded from verifiedAvailable and reported ready", async () => {
    const h = await harness();
    await h.connect();
    const ok = await h.bind();
    expect(ok.status).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.body).toMatchObject({
      apiVersion: 1,
      deploymentId: "dep-1",
      networkState: "verified",
      matchedRefs: [U1, U2],
      verifiedAvailable: "20000000",
      complete: true,
      collateralState: "ready",
      nextCursor: null,
      tip: { slot: TIP.toString() },
    });
    expect(ok.body.bindingId).toEqual(expect.any(String));
    // Collateral not reported, or not in the snapshot, or not ADA-only: missing.
    expect((await h.bind([utxo(U1)], [])).body).toMatchObject({ networkState: "verified", collateralState: "missing", verifiedAvailable: "20000000" });
    expect((await h.bind([utxo(U1)], [U2])).body.collateralState).toBe("missing");
    h.chain.utxos.set(U2, out(ADDR, "5000000", false));
    expect((await h.bind()).body.collateralState).toBe("missing");
  });

  it("empty is awaitingFunding, any mismatch is unverified; neither binds and both revoke", async () => {
    const h = await harness();
    await h.connect();
    const good = await h.bind();
    const empty = await h.bind([], []);
    expect(empty.body).toMatchObject({ networkState: "awaitingFunding", bindingId: null, expiresAt: null, complete: true });
    expect((await h.call("POST", "/api/v1/wallet/positions", { bindingId: good.body.bindingId })).body.code).toBe("binding_stale");
    const good2 = await h.bind();
    // One good and one mismatching UTxO: never verified.
    const mixed = await h.bind([utxo(U1), utxo(U2, "00".repeat(32))], []);
    expect(mixed.body).toMatchObject({ networkState: "unverified", bindingId: null, matchedRefs: [U1] });
    expect((await h.call("POST", "/api/v1/wallet/positions", { bindingId: good2.body.bindingId })).status).toBe(412);
  });

  it("a wrong network or magic is a 412 and revokes the binding", async () => {
    const h = await harness();
    await h.connect();
    const good = await h.bind();
    const wrong = await h.call("POST", "/api/v1/wallet/check", { networkId: 1, changeHex: ADDR, receiveHex: ADDR, utxos: [], collateralRefs: [] });
    expect(wrong.status).toBe(412);
    expect(wrong.body.code).toBe("network_unverified");
    const magic = await h.call("POST", "/api/v1/wallet/check", { networkId: 0, magic: 2, changeHex: ADDR, receiveHex: ADDR, utxos: [], collateralRefs: [] });
    expect(magic.status).toBe(412);
    expect((await h.call("POST", "/api/v1/wallet/positions", { bindingId: good.body.bindingId })).status).toBe(412);
  });

  it("an identical recheck keeps the bindingId; a changed snapshot rotates it", async () => {
    const h = await harness();
    await h.connect();
    const first = await h.bind();
    const again = await h.bind();
    expect(again.body.bindingId).toBe(first.body.bindingId);
    const changed = await h.bind([utxo(U1)], []);
    expect(changed.body.bindingId).not.toBe(first.body.bindingId);
    const stale = await h.call("POST", "/api/v1/intents", h.order(first.body.bindingId), { "idempotency-key": uuid(1) });
    expect(stale.status).toBe(412);
    expect(stale.body.code).toBe("binding_stale");
    const fresh = await h.bind();
    expect(fresh.body.bindingId).not.toBe(first.body.bindingId);
    h.clock.ms += 5 * 60 * 1000 + 1; // binding TTL (tip stays fresh enough)
    h.chain.tip = TIP + 300n;
    const expired = await h.call("POST", "/api/v1/intents", h.order(fresh.body.bindingId), { "idempotency-key": uuid(2) });
    expect(expired.status).toBe(412);
    expect(h.builder.requests).toHaveLength(0);
  });

  it("a binding lives through the expiry of a quote built on it, and a recheck before signing keeps it", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    h.clock.ms += 4 * 60 * 1000; // 4 min into a 5 min binding
    h.chain.tip = TIP + 240n;
    const i = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
    expect(i.status).toBe(201);
    h.clock.ms += 90_000; // past the original binding expiry, inside the quote
    h.chain.tip = TIP + 330n;
    const recheck = await h.bind();
    expect(recheck.body.bindingId).toBe(b.body.bindingId);
    expect(Date.parse(recheck.body.expiresAt)).toBeGreaterThanOrEqual(Date.parse(i.body.expiresAt));
  });

  describe("paging (nextCursor)", () => {
    const many = (n: number, from = 0) =>
      Array.from({ length: n }, (_, k) => utxo(`${(k + from).toString(16).padStart(64, "0")}#0`));
    function fund(h: H, list: Utxo[]) {
      for (const u of list) h.chain.utxos.set(u.ref, out(ADDR, "1000000"));
    }

    it("accumulates pages: 50 then 20, final covers the whole snapshot", async () => {
      const h = await harness();
      await h.connect();
      const all = many(70);
      fund(h, all);
      const p1 = await h.bind(all.slice(0, 50), []);
      expect(p1.body).toMatchObject({ bindingId: null, complete: false, nextCursor: expect.any(String) });
      const p2 = await h.bind(all.slice(50), [], { cursor: p1.body.nextCursor });
      expect(p2.body).toMatchObject({ networkState: "verified", complete: true, nextCursor: null, verifiedAvailable: "70000000" });
      expect(p2.body.matchedRefs).toEqual(all.map((u) => u.ref));
      expect(p2.body.bindingId).toEqual(expect.any(String));
    });

    it("exactly 50: finalPage:true ends the snapshot; without it an empty last page does", async () => {
      const h = await harness();
      await h.connect();
      const all = many(50);
      fund(h, all);
      const once = await h.bind(all, [], { finalPage: true });
      expect(once.body).toMatchObject({ networkState: "verified", complete: true, nextCursor: null });
      const open = await h.bind(all, []);
      expect(open.body).toMatchObject({ complete: false, nextCursor: expect.any(String) });
      const close = await h.bind([], [], { cursor: open.body.nextCursor });
      expect(close.body).toMatchObject({ networkState: "verified", complete: true, bindingId: once.body.bindingId });
    });

    it("finalPage:false keeps a short page open; collateral on a later page is found", async () => {
      const h = await harness();
      await h.connect();
      const p1 = await h.bind([utxo(U1)], [], { finalPage: false });
      expect(p1.body).toMatchObject({ complete: false, collateralState: "missing" });
      const p2 = await h.bind([utxo(U2)], [U2], { cursor: p1.body.nextCursor });
      expect(p2.body).toMatchObject({ networkState: "verified", collateralState: "ready", verifiedAvailable: "20000000", matchedRefs: [U1, U2] });
    });

    it("cursors are one-time and session-bound; a changed account mid-scan is 409; a mismatch on any page is unverified", async () => {
      const h = await harness();
      await h.connect();
      const all = many(51);
      fund(h, all);
      const p1 = await h.bind(all.slice(0, 50), []);
      const p2 = await h.bind(all.slice(50), [], { cursor: p1.body.nextCursor });
      expect(p2.status).toBe(200);
      const replay = await h.bind(all.slice(50), [], { cursor: p1.body.nextCursor });
      expect(replay.status).toBe(412);
      const q1 = await h.bind(all.slice(0, 50), []);
      const other = await h.call("POST", "/api/v1/wallet/check", { networkId: 0, changeHex: "00" + "22".repeat(56), receiveHex: ADDR, utxos: [], collateralRefs: [], cursor: q1.body.nextCursor });
      expect(other.status).toBe(409);
      expect(other.body.code).toBe("wrong_account");
      h.chain.utxos.delete(all[3]!.ref);
      const r1 = await h.bind(all.slice(0, 50), []);
      const r2 = await h.bind(all.slice(50), [], { cursor: r1.body.nextCursor });
      expect(r2.body).toMatchObject({ networkState: "unverified", bindingId: null, complete: true });
    });

    it("continuation pages do not spend the per-session write quota (quota fix)", async () => {
      const h = await harness({ limits: { writes: { capacity: 2, perMs: 60_000 } } });
      await h.connect();
      const all = many(250);
      fund(h, all);
      let cursor: string | undefined;
      let last: Res | undefined;
      for (let k = 0; k < 5; k++) {
        last = await h.bind(all.slice(k * 50, k * 50 + 50), [], { ...(cursor ? { cursor } : {}), ...(k === 4 ? { finalPage: true } : {}) });
        expect(last.status).toBe(200);
        cursor = last.body.nextCursor ?? undefined;
      }
      expect(last!.body).toMatchObject({ networkState: "verified", complete: true });
      // Fresh scans are still limited.
      expect((await h.bind()).status).toBe(200);
      expect((await h.bind()).status).toBe(429);
    });
  });

  it("positions: deploymentId, ISO asOf, binding addresses and actions filtered by capability and mode", async () => {
    const h = await harness({ writeMode: () => "exits" });
    await h.connect();
    const b = await h.bind();
    h.chain.positionsResult = {
      orders: [{ drawId: DRAW, ref: U1, holderHex: ADDR, actions: ["fill", "cancel"] }],
      receipts: [{ drawId: DRAW, ref: U1, unit: POLICY + DRAW + "0001000000000001", number: 1, actions: ["claim", "bogus"] }],
      creatorDraws: [{ drawId: DRAW, actions: ["contribute", "reclaim"] }],
      past: [],
      nextCursor: null,
    };
    const p = await h.call("POST", "/api/v1/wallet/positions", { bindingId: b.body.bindingId });
    expect(p.status).toBe(200);
    expect(p.headers["cache-control"]).toBe("no-store");
    expect(p.body).toMatchObject({ apiVersion: 1, deploymentId: "dep-1", nextCursor: null, past: [] });
    expect(p.body.asOf).toBe(new Date(h.clock.ms).toISOString());
    expect(p.body.orders[0].actions).toEqual(["cancel"]);
    expect(p.body.receipts[0]).toMatchObject({ number: 1, actions: ["claim"] });
    expect(p.body.creatorDraws[0].actions).toEqual(["reclaim"]);
  });
});

it("loads wallet history only for the binding's addresses, without requiring a write mode", async () => {
  const queried: string[][] = [];
  const h = await harness({
    writeMode: () => "disabled",
    walletHistory: async (addresses) => {
      queried.push(addresses);
      return {state:"ready",rows:[{kind:"order-filled",drawId:DRAW}]};
    },
  });
  await h.connect();
  const miss = await h.call("POST", "/api/v1/wallet/positions", {bindingId:"x".repeat(43),view:"history"});
  expect(miss.status).toBeGreaterThanOrEqual(400);
  expect(queried).toHaveLength(0);
  const b = await h.bind();
  const hostile = await h.call("POST", "/api/v1/wallet/positions", {
    bindingId:b.body.bindingId,view:"history",addressesHex:["11".repeat(29)],
  });
  expect(hostile.status).toBe(400);
  const ok = await h.call("POST", "/api/v1/wallet/positions", {bindingId:b.body.bindingId,view:"history"});
  expect(ok.status).toBe(200);
  expect(ok.body).toMatchObject({state:"ready",rows:[{kind:"order-filled",drawId:DRAW}]});
  expect(ok.headers["cache-control"]).toBe("no-store");
  expect(queried).toEqual([[ADDR]]);
});

describe("intents", () => {
  it("builds a quote with the computed window, fee cap and the v1 Intent shape", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const r = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { maxFeeLovelace: "9000000" }), { "idempotency-key": uuid(1) });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      apiVersion: 1,
      deploymentId: "dep-1",
      action: "order",
      validFrom: TIP.toString(),
      validUntil: (TIP + 180n).toString(),
      expiresAt: slotToIso(TIP + 180n),
      feeLovelace: "250000",
      totalCollateral: "0",
      collateralReturn: null,
      walletNet: "-8250000",
      manifestDigest: h.chain.dep!.manifestDigest,
      outputs: [{ addressHex: "70" + POLICY, lovelace: "8000000", assets: {}, datumHash: "da".repeat(32) }],
    });
    expect(r.body.expectedEffects).toEqual({ drawId: DRAW, description: "order" });
    const req = h.builder.requests[0]!;
    expect(req.feeCapLovelace).toBe("2000000"); // service cap wins
    expect(req.window).toEqual({ lowerSlot: TIP.toString(), upperSlotExclusive: (TIP + 180n).toString() });
    expect(req.wallet).toEqual({ changeHex: ADDR, receiveHex: ADDR, utxoRefs: [U1], collateralRefs: [U2] }); // collateral never spendable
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

  it("refused quotes do not spend the build quota (quota fix)", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    for (let n = 1; n <= 6; n++) {
      const r = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { expectedRefs: [`${"ab".repeat(32)}#3`] }), { "idempotency-key": uuid(n) });
      expect(r.status).toBe(409);
    }
    expect((await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(9) })).status).toBe(201);
  });

  it("409 for a wrong phase or a changed pot/node (with latestRef); 412 for a changed release; 404 unknown draw", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const early = await h.call("POST", "/api/v1/intents", { ...h.order(b.body.bindingId), action: "contribute", params: { drawId: DRAW, nonceHex32: NONCE } }, { "idempotency-key": uuid(1) });
    expect(early.status).toBe(409);
    expect(early.body.code).toBe("wrong_phase");
    const stale = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { expectedRefs: [`${"ab".repeat(32)}#3`] }), { "idempotency-key": uuid(2) });
    expect(stale.status).toBe(409);
    expect(stale.body.latestRef).toBe(ROOT);
    const foreign = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { expectedRefs: [ROOT, FACTORY] }), { "idempotency-key": uuid(5) });
    expect(foreign.status).toBe(409);
    const release = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { deploymentId: "dep-0" }), { "idempotency-key": uuid(3) });
    expect(release.status).toBe(412);
    const unknown = await h.call("POST", "/api/v1/intents", { ...h.order(b.body.bindingId), params: { drawId: "0f".repeat(24), qty: 1 } }, { "idempotency-key": uuid(4) });
    expect(unknown.status).toBe(404);
    const shortId = await h.call("POST", "/api/v1/intents", { ...h.order(b.body.bindingId), params: { drawId: "d1", qty: 1 } }, { "idempotency-key": uuid(6) });
    expect(shortId.status).toBe(400);
  });

  it("create: exact [factoryRef, settingsRef] expectedRefs, preset id, a wallet-owned seed; Settings is a delivery prerequisite", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const create = (expectedRefs: string[], params: Record<string, unknown> = {}) => ({
      ...h.order(b.body.bindingId),
      action: "create",
      params: { presetId: "1", creatorSeedRef: U1, ...params },
      expectedRefs,
    });
    expect((await h.call("POST", "/api/v1/intents", create([FACTORY]), { "idempotency-key": uuid(1) })).status).toBe(409);
    expect((await h.call("POST", "/api/v1/intents", create([SETTINGS, FACTORY]), { "idempotency-key": uuid(2) })).status).toBe(409);
    expect((await h.call("POST", "/api/v1/intents", create([FACTORY, SETTINGS], { presetId: "pilot-1" }), { "idempotency-key": uuid(3) })).status).toBe(404);
    const collateralSeed = await h.call("POST", "/api/v1/intents", create([FACTORY, SETTINGS], { creatorSeedRef: U2 }), { "idempotency-key": uuid(4) });
    expect(collateralSeed.body.code).toBe("wrong_account");
    const ok = await h.call("POST", "/api/v1/intents", create([FACTORY, SETTINGS]), { "idempotency-key": uuid(5) });
    expect(ok.status).toBe(201);
    expect(ok.body.expectedEffects).toEqual({ drawId: NEW_DRAW, description: "create" });
    expect(ok.body.totalCollateral).toBe("5000000");
    // Settings moved before the witness: refuse delivery.
    h.chain.dep = deployment({ settingsRef: `${"5f".repeat(32)}#0` });
    const w = await h.call("POST", `/api/v1/intents/${ok.body.id}/witness`, { bodyHash: ok.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(5) });
    expect(w.status).toBe(409);
    expect(h.submitter.sent).toHaveLength(0);
    // No Settings ref: create is not offered.
    h.chain.dep = deployment({ settingsRef: null });
    const none = await h.call("POST", "/api/v1/intents", create([FACTORY]), { "idempotency-key": uuid(6) });
    expect(none.status).toBe(503);
    expect(none.body.code).toBe("action_unavailable");
  });

  it("writeMode exits allows only exit actions; unadvertised actions are refused", async () => {
    const h = await harness({ writeMode: () => "exits" });
    await h.connect();
    const b = await h.bind();
    const r = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("writes_paused");
    const d = await harness();
    d.chain.dep = deployment({ capabilities: ["claim"] });
    await d.connect();
    const b2 = await d.bind();
    expect((await d.call("POST", "/api/v1/intents", d.order(b2.body.bindingId), { "idempotency-key": uuid(1) })).body.code).toBe("action_unavailable");
    expect(h.builder.requests).toHaveLength(0);
  });

  it("receipt actions need a wallet-owned receipt named in expectedRefs", async () => {
    const h = await harness();
    h.chain.draw.facts = { ...h.chain.draw.facts, merged: true, settled: true, swept: true };
    h.chain.draw.view = { ...h.chain.draw.view, nodeRef: undefined };
    await h.connect();
    const b = await h.bind();
    const claim = (receiptRef: string, expectedRefs: string[]) => ({
      ...h.order(b.body.bindingId),
      action: "claim",
      params: { drawId: DRAW, receiptRef, unit: POLICY + DRAW + "0001000000000001" },
      expectedRefs,
    });
    expect((await h.call("POST", "/api/v1/intents", claim(U1, [ROOT]), { "idempotency-key": uuid(1) })).status).toBe(400);
    expect((await h.call("POST", "/api/v1/intents", claim(U2, [ROOT, U2]), { "idempotency-key": uuid(2) })).body.code).toBe("wrong_account");
    expect((await h.call("POST", "/api/v1/intents", claim(U1, [ROOT, U1]), { "idempotency-key": uuid(3) })).status).toBe(201);
  });

  it("cancel needs only the live order ref and survives the pot being gone; exits mode still allows it", async () => {
    const ORDER = `${"0d".repeat(32)}#0`;
    const h = await harness({ writeMode: () => "exits" });
    h.chain.utxos.set(ORDER, out("70" + POLICY, "8000000", true));
    h.chain.draw = { ...h.chain.draw, id: "ff".repeat(24) }; // our draw is archived / unknown to the reader
    await h.connect();
    const b = await h.bind();
    const cancel = (expectedRefs: string[]) => ({ ...h.order(b.body.bindingId), action: "cancel", params: { drawId: DRAW, orderRef: ORDER }, expectedRefs });
    expect((await h.call("POST", "/api/v1/intents", cancel([ROOT, ORDER]), { "idempotency-key": uuid(1) })).status).toBe(400);
    const ok = await h.call("POST", "/api/v1/intents", cancel([ORDER]), { "idempotency-key": uuid(2) });
    expect(ok.status).toBe(201);
    expect(ok.body.expectedEffects).toEqual({ drawId: DRAW, description: "cancel" });
    h.chain.spent.add(ORDER);
    expect((await h.call("POST", "/api/v1/intents", cancel([ORDER]), { "idempotency-key": uuid(3) })).status).toBe(409);
  });

  it("a malformed builder result is a 503, never passed through", async () => {
    const cases: Partial<Record<keyof BuiltIntent, unknown>>[] = [
      { walletNet: { lovelace: "-1" } },
      { walletNet: "-0" },
      { outputs: [{ address: "addr_test1", lovelace: "1" }] },
      { outputs: [{ addressHex: "70", lovelace: "1", assets: { lovelace: "1" } }] },
      { expectedEffects: { drawId: "0f".repeat(24), description: "x" } },
      { expectedEffects: { action: "order" } },
      { feeLovelace: "0" },
      { requiredSigners: ["99"] },
    ];
    for (const override of cases) {
      const h = await harness();
      h.builder.override = override;
      await h.connect();
      const b = await h.bind();
      const r = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
      expect(r.status, JSON.stringify(override)).toBe(503);
    }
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
  it("an order may omit pot and node, but a sold-out draw before delivery prevents submission", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const headers = { "idempotency-key": uuid(1) };
    const quote = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId, { expectedRefs: [] }), headers);
    expect(quote.status).toBe(201);
    h.chain.draw.facts.soldOut = true;
    const res = await h.call("POST", `/api/v1/intents/${quote.body.id}/witness`, { bodyHash: quote.body.bodyHash, witnessSetCbor: WITNESS }, headers);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("contention");
    expect(h.submitter.sent).toHaveLength(0);
  });

  it("assembles, persists, delivers once and replays the same 202 receipt", async () => {
    const h = await harness();
    const { intent, witness } = await signedIntent(h);
    expect(witness.status).toBe(202);
    expect(witness.body).toEqual({
      apiVersion: 1,
      requestId: expect.any(String),
      deploymentId: "dep-1",
      id: intent.body.id,
      txHash: intent.body.bodyHash,
      status: "submitted",
      statusUrl: `/api/v1/intents/${intent.body.id}`,
    });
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

  it("410 for a definitely expired unused quote; 409 if an input or reference script was spent", async () => {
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
    expect((await h.call("GET", `/api/v1/intents/${i.body.id}`)).body).toMatchObject({ status: "expired", recovery: "track" });
    expect(h.submitter.sent).toHaveLength(0);
  });

  it("a submit timeout returns a trackable 202 with status unknown", async () => {
    const h = await harness();
    h.submitter.outcomes.push({ kind: "unknown", reason: "timeout" });
    const { witness } = await signedIntent(h);
    expect(witness.status).toBe(202);
    expect(witness.body.status).toBe("unknown");
    expect(witness.body.txHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("an explicit ledger rejection is a 202 unknown receipt, then tracked as rejected", async () => {
    const h = await harness();
    h.submitter.outcomes.push({ kind: "rejected", reason: "ValueNotConserved" });
    const { intent, witness } = await signedIntent(h);
    expect(witness.body.status).toBe("unknown");
    expect((await h.call("GET", `/api/v1/intents/${intent.body.id}`)).body).toMatchObject({ status: "rejected", recovery: "track" });
  });

  it("the signed payload and outbox entry are durable before the submitter is called", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seal-draw-app-"));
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
    const dir = mkdtempSync(join(tmpdir(), "seal-draw-app-"));
    dirs.push(dir);
    const path = join(dir, "journal.jsonl");
    const store = FileStore.open(path);
    const h = await harness({ store });
    h.submitter.outcomes.push({ kind: "unknown", reason: "socket hang up" });
    const { witness } = await signedIntent(h);
    expect(witness.body.status).toBe("unknown");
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

describe("tracking (GET /intents/:id and /tx/:hash)", () => {
  it("returns the v1 Tx with action, drawId, ISO lastCheckedAt; 404 and timeouts stay 'track'", async () => {
    const h = await harness();
    const { intent } = await signedIntent(h);
    const url = `/api/v1/intents/${intent.body.id}`;
    h.chain.observations.push({ kind: "not_seen", tipSlot: (TIP + 10n).toString(), secondSource: null });
    const first = await h.call("GET", url);
    expect(first.body).toEqual({
      apiVersion: 1,
      requestId: expect.any(String),
      deploymentId: "dep-1",
      id: intent.body.id,
      txHash: intent.body.bodyHash,
      action: "order",
      drawId: DRAW,
      status: "submitted",
      validUntil: (TIP + 180n).toString(),
      inclusion: null,
      validContract: null,
      effects: "pending",
      lastCheckedAt: new Date(h.clock.ms).toISOString(),
      recovery: "track",
    });
    h.chain.observations.push({ kind: "unavailable", reason: "timeout" });
    expect((await h.call("GET", url)).body).toMatchObject({ status: "submitted", recovery: "track" });
  });

  it("depth ≥ 3 without verified effects is not confirmed; verified effects confirm and complete", async () => {
    const h = await harness();
    const { intent } = await signedIntent(h);
    const url = `/api/v1/intents/${intent.body.id}`;
    h.chain.observations.push(included(1, { effects: "verified" }));
    expect((await h.call("GET", url)).body).toMatchObject({ status: "included", effects: "verified", recovery: "track", inclusion: { depth: 1 } });
    h.chain.observations.push(included(3));
    expect((await h.call("GET", url)).body).toMatchObject({ status: "included", effects: "pending", recovery: "track", validContract: true });
    h.chain.observations.push(included(3, { effects: "mismatch" }));
    expect((await h.call("GET", url)).body).toMatchObject({ status: "included", effects: "mismatch", recovery: "track" });
    h.chain.observations.push(included(4, { effects: "verified" }));
    const conf = (await h.call("GET", url)).body;
    expect(conf).toMatchObject({ status: "confirmed", effects: "verified", recovery: "complete", inclusion: { blockHash: BLOCK, depth: 4 } });
    // Public tx status, without the private id for another session.
    const pub = await h.call("GET", `/api/v1/tx/${conf.txHash}`, undefined, { cookie: "" });
    expect(pub.body).toMatchObject({ status: "confirmed", action: "order", drawId: DRAW, deploymentId: "dep-1" });
    expect(pub.body.id).toBeUndefined();
  });

  it("delivery unknown stays unknown/track; a rollback is rolledBack; a script failure is failed, rebuild only at depth 3", async () => {
    const h = await harness();
    h.submitter.outcomes.push({ kind: "unknown", reason: "timeout" });
    const { intent } = await signedIntent(h);
    const url = `/api/v1/intents/${intent.body.id}`;
    h.chain.observations.push({ kind: "not_seen", tipSlot: (TIP + 500n).toString(), secondSource: null });
    expect((await h.call("GET", url)).body).toMatchObject({ status: "unknown", recovery: "track" });
    h.chain.observations.push(included(1));
    expect((await h.call("GET", url)).body.status).toBe("included");

    const r = await harness();
    const s = await signedIntent(r);
    const u = `/api/v1/intents/${s.intent.body.id}`;
    r.chain.observations.push(included(2, { validContract: false }));
    expect((await r.call("GET", u)).body).toMatchObject({ status: "failed", validContract: false, recovery: "track" });
    r.chain.observations.push(included(3, { validContract: false }));
    expect((await r.call("GET", u)).body).toMatchObject({ status: "failed", recovery: "rebuild" });

    const k = await harness();
    const t = await signedIntent(k);
    const v = `/api/v1/intents/${t.intent.body.id}`;
    k.chain.observations.push(included(1));
    await k.call("GET", v);
    // A rollback is reported by the lifecycle (rolled_back event); emulate via the store.
    const rec = (await k.store.read((x) => x.intent(t.intent.body.id)))!;
    await k.store.commit([{ t: "intent", v: { ...rec, tx: { ...rec.tx, status: "submitted", inclusion: null, validContract: null, effects: null, rollbacks: 1 } } }]);
    k.chain.observations.push({ kind: "not_seen", tipSlot: (TIP + 30n).toString(), secondSource: null });
    expect((await k.call("GET", v)).body).toMatchObject({ status: "rolledBack", recovery: "track" });
  });

  it("only a two-source reconciliation past validUntil returns rebuild", async () => {
    const h = await harness();
    h.submitter.outcomes.push({ kind: "rejected", reason: "BadInputs" });
    const { intent } = await signedIntent(h);
    const url = `/api/v1/intents/${intent.body.id}`;
    const until = TIP + 180n;
    h.chain.tip = until + 5n;
    h.clock.ms += 185_000;
    // Primary 404 past expiry alone: still track.
    h.chain.observations.push({ kind: "not_seen", tipSlot: (until + 5n).toString(), secondSource: null });
    expect((await h.call("GET", url)).body).toMatchObject({ status: "rejected", recovery: "track" });
    h.chain.observations.push({ kind: "not_seen", tipSlot: (until + 5n).toString(), secondSource: { tipSlot: (until + 1n).toString(), seenOriginal: false, inputs: "unknown" } });
    expect((await h.call("GET", url)).body.recovery).toBe("track");
    h.chain.observations.push({ kind: "not_seen", tipSlot: (until + 5n).toString(), secondSource: { tipSlot: (until + 1n).toString(), seenOriginal: false, inputs: "all_unspent" } });
    expect((await h.call("GET", url)).body).toMatchObject({ status: "rejected", recovery: "rebuild" });

    // In-flight: two-source evidence concludes expired or conflict, both rebuild.
    const g = await harness();
    g.submitter.outcomes.push({ kind: "unknown", reason: "timeout" });
    const s = await signedIntent(g);
    g.chain.tip = until + 5n;
    g.clock.ms += 185_000;
    g.chain.observations.push({ kind: "not_seen", tipSlot: (until + 5n).toString(), secondSource: { tipSlot: until.toString(), seenOriginal: false, inputs: "spent_by_other" } });
    expect((await g.call("GET", `/api/v1/intents/${s.intent.body.id}`)).body).toMatchObject({ status: "conflict", recovery: "rebuild" });
  });

  it("an expired, never-witnessed quote is tracked by its body hash until reconciled", async () => {
    const h = await harness();
    await h.connect();
    const b = await h.bind();
    const i = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
    // The browser records bodyHash as the tx hash before posting the witness.
    const tx = `/api/v1/tx/${i.body.bodyHash}`;
    expect((await h.call("GET", tx)).body).toMatchObject({ status: "unknown", recovery: "track", txHash: i.body.bodyHash, action: "order", drawId: DRAW });
    const until = TIP + 180n;
    h.chain.tip = until + 2n;
    h.clock.ms += 182_000;
    expect((await h.call("GET", tx)).body).toMatchObject({ status: "expired", recovery: "track" });
    h.chain.observations.push({ kind: "not_seen", tipSlot: (until + 2n).toString(), secondSource: { tipSlot: until.toString(), seenOriginal: false, inputs: "all_unspent" } });
    expect((await h.call("GET", tx)).body).toMatchObject({ status: "expired", recovery: "rebuild" });
    expect(h.chain.txQueries).toContain(i.body.bodyHash);
  });

  it("an untracked hash is a 404 (never 'expired'); a malformed hash is 400", async () => {
    const h = await harness();
    const r = await h.call("GET", `/api/v1/tx/${"12".repeat(32)}`);
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ apiVersion: 1, code: "not_found" });
    expect((await h.call("GET", "/api/v1/tx/XYZ")).status).toBe(400);
  });
});

describe("draws and jobs", () => {
  it("draw detail is a flat v1 Draw: pot stateRef, nodeRef, slots with ISO times, admissible actions, tip", async () => {
    const h = await harness();
    const r = await h.call("GET", `/api/v1/draws/${DRAW}`);
    expect(r.status).toBe(200);
    const C = TIP + 1000n;
    expect(r.body).toMatchObject({
      apiVersion: 1,
      deploymentId: "dep-1",
      id: DRAW,
      stateRef: ROOT,
      nodeRef: NODE,
      terms: PRESET,
      phase: "sale",
      issued: 0,
      closeSlot: C.toString(),
      sealEnd: (C + 180n).toString(),
      refundAt: (C + 7200n).toString(),
      closeTime: slotToIso(C),
      sealEndTime: slotToIso(C + 180n),
      refundTime: slotToIso(C + 7200n),
      admissibleActions: ["order"],
      tip: { slot: TIP.toString() },
    });
    expect((await h.call("GET", "/api/v1/draws/zzz")).status).toBe(404);
    expect((await h.call("GET", "/api/v1/draws/d1")).status).toBe(404);
    expect((await h.call("GET", "/api/v1/draws?limit=26")).status).toBe(400);
    expect((await h.call("GET", "/api/v1/draws?deploymentId=other")).status).toBe(404);
    expect((await h.call("GET", "/api/v1/draws?phase=contribution")).status).toBe(400);
  });

  it("draw lists add the tip and filter actions by capability and write mode", async () => {
    const h = await harness();
    h.chain.dep = deployment({ capabilities: ["order", "contribute", "claim"] });
    const r = await h.call("GET", "/api/v1/draws?phase=sale");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ apiVersion: 1, deploymentId: "dep-1", nextCursor: null, tip: { slot: TIP.toString() } });
    expect(r.body.items).toEqual([{ id: DRAW, deploymentId: "dep-1", stateRef: ROOT, phase: "sale", admissibleActions: ["order", "contribute"], tip: r.body.tip }]);
    const x = await harness({ writeMode: () => "exits" });
    expect((await x.call("GET", `/api/v1/draws/${DRAW}`)).body.admissibleActions).toEqual([]);
  });

  it("losing receipt cleanup is admissible only after the claim, while the pot is live", async () => {
    const h = await harness();
    h.chain.tip = TIP + 2000n; // after the seal, before the timeout
    h.clock.ms += 2000_000;
    const settled = { ...h.chain.draw.facts, merged: true, settled: true, swept: true };
    h.chain.draw.facts = settled;
    expect((await h.call("GET", `/api/v1/draws/${DRAW}`)).body.admissibleActions).toEqual(["claim"]);
    h.chain.draw.facts = { ...settled, claimed: true };
    expect((await h.call("GET", `/api/v1/draws/${DRAW}`)).body.admissibleActions).toEqual(["reclaim", "burnLosing"]);
    h.chain.draw.stateRef = null;
    expect((await h.call("GET", `/api/v1/draws/${DRAW}`)).body.admissibleActions).toEqual([]);
  });

  it("one advancing job per draw; expectedRef must be current; GET uses the v1 job fields", async () => {
    const h = await harness();
    await h.connect();
    const body = { deploymentId: "dep-1", drawId: DRAW, task: "advance", expectedRef: ROOT };
    const a = await h.call("POST", "/api/v1/jobs", body, { "idempotency-key": uuid(1) });
    expect(a.status).toBe(202);
    expect(a.body).toMatchObject({ apiVersion: 1, deploymentId: "dep-1", phase: "queued", statusUrl: `/api/v1/jobs/${a.body.jobId}` });
    const b = await h.call("POST", "/api/v1/jobs", body, { "idempotency-key": uuid(2) });
    expect(b.body.jobId).toBe(a.body.jobId);
    const stale = await h.call("POST", "/api/v1/jobs", { ...body, expectedRef: `${"01".repeat(32)}#0` }, { "idempotency-key": uuid(3) });
    expect(stale.status).toBe(409);
    expect(stale.body.latestRef).toBe(ROOT);
    const g = await h.call("GET", `/api/v1/jobs/${a.body.jobId}`);
    expect(g.body).toEqual({ apiVersion: 1, requestId: expect.any(String), deploymentId: "dep-1", jobId: a.body.jobId, drawId: DRAW, phase: "queued" });
    expect((await h.call("GET", "/api/v1/jobs/unknown")).status).toBe(404);
  });

  it("30 reads per minute per IP, then 429 with Retry-After", async () => {
    const h = await harness();
    for (let i = 0; i < 30; i++) expect((await h.call("GET", `/api/v1/draws/${DRAW}`)).status).toBe(200);
    const r = await h.call("GET", `/api/v1/draws/${DRAW}`);
    expect(r.status).toBe(429);
    expect(r.headers["retry-after"]).toBe("2");
  });
});

// ---- V2 beside the pilot -------------------------------------------------------------

const POLICY2 = "cd".repeat(28);
const FACTORY2_HASH = "fd".repeat(28);
const FACTORY2 = `${"fb".repeat(32)}#0`;
const SETTINGS2 = `${"5d".repeat(32)}#0`;
const SCRIPT_REF2 = `${"5b".repeat(32)}#0`;
const ROOT2 = `${"a2".repeat(32)}#0`;
const NODE2 = `${"a3".repeat(32)}#1`;

/** A V2 release: factory referenced, never spent; no admission count or deadline; capacity is the encoding bound. */
function deploymentV2(over: Partial<Deployment> = {}): Deployment {
  const base: Deployment = {
    id: "dep-2",
    manifestDigest: "",
    capabilities: [...ALL_ACTIONS],
    preset: { ...PRESET, id: "2", capacity: 16_777_216 },
    factoryRef: FACTORY2,
    settingsRef: SETTINGS2,
    policy: POLICY2,
    scriptHex: "70" + POLICY2,
    factoryHex: "70" + FACTORY2_HASH,
    factoryUnit: FACTORY2_HASH + FACTORY_NAME_HEX,
    scriptRefs: [SCRIPT_REF2],
    ...over,
  };
  return { ...base, manifestDigest: over.manifestDigest ?? manifestDigest(manifestOf(base)) };
}

/** The pilot pinned as a legacy release (exits only), V2 current, a V2 draw on sale. */
async function twoReleases(pinLegacy = true, pilot = deployment(), over: Partial<AppDeps> = {}) {
  const h = await harness({
    config: { network: "preprod", origin: ORIGIN, ...(pinLegacy ? { legacyManifestDigests: [pilot.manifestDigest] } : {}) },
    ...over,
  });
  h.chain.dep = deploymentV2();
  h.chain.legacy = [pilot];
  for (const [r, a] of [[FACTORY2, FACTORY2_HASH], [SETTINGS2, "36".repeat(28)], [SCRIPT_REF2, "37".repeat(28)], [ROOT2, POLICY2], [NODE2, POLICY2]] as const) {
    h.chain.utxos.set(r, out("70" + a, "3000000", false));
  }
  h.chain.draw = { ...h.chain.draw, deploymentId: "dep-2", stateRef: ROOT2, view: { ...h.chain.draw.view, nodeRef: NODE2 } };
  // The builder pays the V2 script by default.
  h.builder.override = { outputs: [{ addressHex: "70" + POLICY2, lovelace: "8000000", assets: {}, datumHash: "da".repeat(32) }] };
  return h;
}

const orderV2 = (bindingId: string, extra: Record<string, unknown> = {}) => ({
  deploymentId: "dep-2",
  bindingId,
  action: "order",
  params: { drawId: DRAW, qty: 1 },
  expectedRefs: [ROOT2, NODE2],
  maxFeeLovelace: "2000000",
  ...extra,
});

describe("V2 release beside the pinned pilot", () => {
  it("context serves V2 as current (referenced factory, no count or deadline) and the pilot draining, without create", async () => {
    const h = await twoReleases();
    const r = await h.connect();
    expect(r.body.deploymentId).toBe("dep-2");
    expect(r.body.deployment).toMatchObject({ id: "dep-2", factoryMode: "referenced", factoryRef: FACTORY2, settingsRef: SETTINGS2 });
    expect(r.body.deployment).not.toHaveProperty("remainingCreates");
    expect(r.body.deployment).not.toHaveProperty("admissionsEnd");
    expect(r.body.deployment.preset.capacity).toBe(16_777_216);
    expect(r.body.legacyDeployments).toHaveLength(1);
    expect(r.body.legacyDeployments[0]).toMatchObject({ id: "dep-1", factoryMode: "counted", writeMode: "open", phase: "drain" });
    expect(r.body.legacyDeployments[0].capabilities).toEqual(ALL_ACTIONS.filter((a) => a !== "create"));
  });

  it("an unpinned, colliding or half-counted legacy manifest is never served", async () => {
    const unpinned = await twoReleases(false);
    expect((await unpinned.connect()).body).not.toHaveProperty("legacyDeployments");
    // Pinned, but aliasing the current release's draw policy or ID: dropped.
    for (const alias of [{ policy: POLICY2, scriptHex: "70" + POLICY2 }, { id: "dep-2" }]) {
      const clash = await twoReleases(true, deployment(alias));
      expect((await clash.connect()).body).not.toHaveProperty("legacyDeployments");
    }
    // A V2-shaped deployment must declare the encoding bound; a fake round number is refused.
    const fake = await twoReleases();
    fake.chain.dep = deploymentV2({ preset: { ...PRESET, id: "2", capacity: 1_000_000_000 } });
    expect((await fake.connect()).body.deployment).toBeNull();
    // Half a pilot factory (count without deadline) is malformed.
    const half = await twoReleases();
    half.chain.dep = deploymentV2({ remainingCreates: 3 });
    expect((await half.connect()).body.deployment).toBeNull();
  });

  it("V2 create references the factory, takes an optional creator cap and has no admission deadline", async () => {
    const h = await twoReleases();
    h.chain.tip = TIP + 31_536_000n; // a year on: no expiry
    h.clock.ms += 31_536_000_000;
    await h.connect();
    const b = await h.bind();
    const create = (params: Record<string, unknown>) => ({
      ...orderV2(b.body.bindingId),
      action: "create",
      params: { presetId: "2", creatorSeedRef: U1, ...params },
      expectedRefs: [FACTORY2, SETTINGS2],
    });
    for (const [n, bad] of [[1, "0"], [2, "16777217"], [3, "1.5"], [4, 12]] as const) {
      expect((await h.call("POST", "/api/v1/intents", create({ maxIssued: bad }), { "idempotency-key": uuid(n) })).status).toBe(400);
    }
    // A builder that spends the referenced factory is refused, never presented.
    const spent = await h.call("POST", "/api/v1/intents", create({}), { "idempotency-key": uuid(5) });
    expect(spent.status).toBe(503);
    h.builder.override = { ...h.builder.override, inputs: [U1] };
    const ok = await h.call("POST", "/api/v1/intents", create({ maxIssued: "12" }), { "idempotency-key": uuid(6) });
    expect(ok.status).toBe(201);
    expect(h.builder.requests.at(-1)!.params).toEqual({ presetId: "2", creatorSeedRef: U1, maxIssued: "12" });
    const nocap = await h.call("POST", "/api/v1/intents", create({ maxIssued: "16777216" }), { "idempotency-key": uuid(7) });
    expect(nocap.status).toBe(201);
    // Delivery needs the factory as a live reference, not a spent input.
    const w = await h.call("POST", `/api/v1/intents/${ok.body.id}/witness`, { bodyHash: ok.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(6) });
    expect(w.status).toBe(202);
  });

  it("without a ready V2 worker only V2 Create closes: V2 orders and every pilot flow stay open, no exits-only fallback", async () => {
    let ready = false;
    const h = await twoReleases(true, deployment(), {
      createGate: (id) => id === "dep-2" && ready,
      limits: { builds: { capacity: 20, perMs: 60_000 }, writes: { capacity: 40, perMs: 60_000 }, liveUnsigned: 100 },
    });
    const ctx = await h.connect();
    expect(ctx.body.service.writeMode).toBe("open");
    expect(ctx.body.deployment.capabilities).toEqual(ALL_ACTIONS.filter((a) => a !== "create"));
    expect(ctx.body.legacyDeployments[0]).toMatchObject({ id: "dep-1", writeMode: "open", phase: "drain" });
    expect(ctx.body.legacyDeployments[0].capabilities).toEqual(ALL_ACTIONS.filter((a) => a !== "create"));
    const b = await h.bind();
    h.builder.override = { ...h.builder.override, inputs: [U1] };
    const create = { ...orderV2(b.body.bindingId), action: "create", params: { presetId: "2", creatorSeedRef: U1 }, expectedRefs: [FACTORY2, SETTINGS2] };
    const closed = await h.call("POST", "/api/v1/intents", create, { "idempotency-key": uuid(1) });
    expect(closed.body.code).toBe("writes_paused");
    // Everything else on V2 continues.
    h.builder.override = { outputs: [{ addressHex: "70" + POLICY2, lovelace: "8000000", assets: {}, datumHash: "da".repeat(32) }] };
    expect((await h.call("POST", "/api/v1/intents", orderV2(b.body.bindingId), { "idempotency-key": uuid(2) })).status).toBe(201);
    // The pilot is untouched: its open draw sells, fills and settles.
    h.builder.override = undefined;
    h.chain.draw = { ...h.chain.draw, deploymentId: "dep-1", stateRef: ROOT, view: { ...h.chain.draw.view, nodeRef: NODE } };
    expect((await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(3) })).status).toBe(201);
    h.chain.utxos.set(U2, out(ADDR, "8000000", true));
    const fill = await h.call("POST", "/api/v1/intents",
      { ...h.order(b.body.bindingId), action: "fill", params: { drawId: DRAW, orderRef: U2 }, expectedRefs: [ROOT, NODE, U2] },
      { "idempotency-key": uuid(4) });
    expect(fill.status).toBe(201);
    // A worker that becomes ready opens V2 Create; a throwing gate closes it again.
    ready = true;
    expect((await h.call("GET", "/api/v1/context")).body.deployment.capabilities).toContain("create");
    h.chain.draw = { ...h.chain.draw, deploymentId: "dep-2", stateRef: ROOT2, view: { ...h.chain.draw.view, nodeRef: NODE2 } };
    h.builder.override = { outputs: [{ addressHex: "70" + POLICY2, lovelace: "8000000", assets: {}, datumHash: "da".repeat(32) }], inputs: [U1] };
    expect((await h.call("POST", "/api/v1/intents", create, { "idempotency-key": uuid(5) })).status).toBe(201);
  });

  it("draining: the pilot takes no new draws, but its open draw keeps selling, filling and settling", async () => {
    const h = await twoReleases();
    h.chain.draw = { ...h.chain.draw, deploymentId: "dep-1", stateRef: ROOT, view: { ...h.chain.draw.view, nodeRef: NODE } };
    h.builder.override = undefined;
    await h.connect();
    const b = await h.bind();
    const create = await h.call("POST", "/api/v1/intents",
      { ...h.order(b.body.bindingId), action: "create", params: { presetId: "1", creatorSeedRef: U1 }, expectedRefs: [FACTORY, SETTINGS] },
      { "idempotency-key": uuid(1) });
    expect(create.body.code).toBe("writes_paused");
    // A pilot draw already on sale still takes orders until its own close.
    const order = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(2) });
    expect(order.status).toBe(201);
    expect(order.body.deploymentId).toBe("dep-1");
    const w = await h.call("POST", `/api/v1/intents/${order.body.id}/witness`, { bodyHash: order.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(2) });
    expect(w.status).toBe(202);
    // Placed orders are filled, and the settlement worker keeps advancing the draw.
    h.chain.utxos.set(U2, out(ADDR, "8000000", true));
    const fill = await h.call("POST", "/api/v1/intents",
      { ...h.order(b.body.bindingId), action: "fill", params: { drawId: DRAW, orderRef: U2 }, expectedRefs: [ROOT, NODE, U2] },
      { "idempotency-key": uuid(3) });
    expect(fill.status).toBe(201);
    const job = await h.call("POST", "/api/v1/jobs", { deploymentId: "dep-1", drawId: DRAW, task: "advance", expectedRef: ROOT }, { "idempotency-key": uuid(4) });
    expect(job.status).toBe(202);
    expect(job.body.deploymentId).toBe("dep-1");
    // The draw's own on-chain window ends its sale: no timer in the service.
    expect((await h.call("GET", `/api/v1/draws/${DRAW}`)).body.admissibleActions).toEqual(["order"]);
    h.chain.tip = BigInt(h.chain.draw.facts.closeSlot);
    h.clock.ms = Number(slotToPosix(h.chain.tip)) * 1000;
    expect((await h.call("GET", `/api/v1/draws/${DRAW}`)).body.admissibleActions).toEqual(["contribute"]);
  });

  it("recovery: after the operator ends draining, no new orders; placed orders still fill or cancel; exits continue", async () => {
    let phase: "drain" | "recovery" = "drain";
    const pilot = deployment();
    const h = await harness({
      config: { network: "preprod", origin: ORIGIN, legacyManifestDigests: [pilot.manifestDigest] },
      legacyPhase: (id) => (id === "dep-1" ? phase : "drain"),
      limits: { builds: { capacity: 20, perMs: 60_000 }, writes: { capacity: 40, perMs: 60_000 }, liveUnsigned: 100 },
    });
    h.chain.dep = deploymentV2();
    h.chain.legacy = [pilot];
    for (const [r, a] of [[FACTORY2, FACTORY2_HASH], [SETTINGS2, "36".repeat(28)], [SCRIPT_REF2, "37".repeat(28)]] as const) {
      h.chain.utxos.set(r, out("70" + a, "3000000", false));
    }
    await h.connect();
    const b = await h.bind();
    // A quote built while draining is not signed after the switch.
    const early = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) });
    expect(early.status).toBe(201);
    phase = "recovery";
    const ctx = await h.call("GET", "/api/v1/context");
    expect(ctx.body.legacyDeployments[0]).toMatchObject({ id: "dep-1", phase: "recovery" });
    expect(ctx.body.legacyDeployments[0].capabilities).not.toContain("order");
    expect(ctx.body.legacyDeployments[0].capabilities).toContain("fill");
    const late = await h.call("POST", `/api/v1/intents/${early.body.id}/witness`, { bodyHash: early.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(1) });
    expect(late.body.code).toBe("writes_paused");
    const order = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(2) });
    expect(order.body.code).toBe("writes_paused");
    expect((await h.call("GET", `/api/v1/draws/${DRAW}`)).body.admissibleActions).toEqual([]);
    // An order already on chain is not stranded: it can be filled before close...
    h.chain.utxos.set(U2, out(ADDR, "8000000", true));
    const fill = await h.call("POST", "/api/v1/intents",
      { ...h.order(b.body.bindingId), action: "fill", params: { drawId: DRAW, orderRef: U2 }, expectedRefs: [ROOT, NODE, U2] },
      { "idempotency-key": uuid(3) });
    expect(fill.status).toBe(201);
    // ...or cancelled by its owner at any time.
    const cancel = await h.call("POST", "/api/v1/intents",
      { ...h.order(b.body.bindingId), action: "cancel", params: { drawId: DRAW, orderRef: U1 }, expectedRefs: [U1] },
      { "idempotency-key": uuid(4) });
    expect(cancel.status).toBe(201);
    const w = await h.call("POST", `/api/v1/intents/${cancel.body.id}/witness`, { bodyHash: cancel.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(4) });
    expect(w.status).toBe(202);
    // Settlement jobs continue in recovery.
    const job = await h.call("POST", "/api/v1/jobs", { deploymentId: "dep-1", drawId: DRAW, task: "advance", expectedRef: ROOT }, { "idempotency-key": uuid(5) });
    expect(job.status).toBe(202);
  });

  it("a failing V2 reader disables V2 only: the pilot keeps its draws, exits and an in-flight intent", async () => {
    const h = await twoReleases(true, deployment(), {
      limits: { builds: { capacity: 20, perMs: 60_000 }, writes: { capacity: 40, perMs: 60_000 }, liveUnsigned: 100 },
    });
    h.chain.draw = { ...h.chain.draw, deploymentId: "dep-1", stateRef: ROOT, view: { ...h.chain.draw.view, nodeRef: NODE } };
    h.builder.override = undefined;
    await h.connect();
    const b = await h.bind();
    // Quoted while V2 is healthy...
    const cancel = await h.call("POST", "/api/v1/intents",
      { ...h.order(b.body.bindingId), action: "cancel", params: { drawId: DRAW, orderRef: U1 }, expectedRefs: [U1] },
      { "idempotency-key": uuid(1) });
    expect(cancel.status).toBe(201);
    // ...then V2's reader fails.
    h.chain.depDown = true;
    const ctx = await h.call("GET", "/api/v1/context");
    expect(ctx.status).toBe(200);
    expect(ctx.body.deployment).toBeNull();
    expect(ctx.body.deploymentId).toBeNull();
    expect(ctx.body.service.writeMode).toBe("disabled");
    expect(ctx.body.legacyDeployments[0]).toMatchObject({ id: "dep-1", writeMode: "open", phase: "drain" });
    // The in-flight pilot intent still delivers.
    const w = await h.call("POST", `/api/v1/intents/${cancel.body.id}/witness`, { bodyHash: cancel.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(1) });
    expect(w.status).toBe(202);
    expect(h.submitter.sent).toHaveLength(1);
    // New pilot actions still build: an order on its open draw, a fill and a settlement job.
    const order = await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(2) });
    expect(order.status).toBe(201);
    h.chain.utxos.set(U2, out(ADDR, "8000000", true));
    const fill = await h.call("POST", "/api/v1/intents",
      { ...h.order(b.body.bindingId), action: "fill", params: { drawId: DRAW, orderRef: U2 }, expectedRefs: [ROOT, NODE, U2] },
      { "idempotency-key": uuid(3) });
    expect(fill.status).toBe(201);
    const job = await h.call("POST", "/api/v1/jobs", { deploymentId: "dep-1", drawId: DRAW, task: "advance", expectedRef: ROOT }, { "idempotency-key": uuid(4) });
    expect(job.status).toBe(202);
    // Pilot reads and positions keep working.
    expect((await h.call("GET", `/api/v1/draws/${DRAW}`)).body.deploymentId).toBe("dep-1");
    expect((await h.call("GET", "/api/v1/draws?deploymentId=dep-1")).status).toBe(200);
    const pos = await h.call("POST", "/api/v1/wallet/positions", { bindingId: b.body.bindingId });
    expect(pos.status).toBe(200);
    // V2 is not served: a V2 intent is refused, never routed to the pilot.
    const v2 = await h.call("POST", "/api/v1/intents", orderV2(b.body.bindingId), { "idempotency-key": uuid(5) });
    expect(v2.body.code).toBe("release_digest_changed");
    expect(h.builder.requests.every((r) => r.deploymentId === "dep-1")).toBe(true);
  });

  it("a V2 manifest that does not match its pin is not served; the pilot is unaffected", async () => {
    const pilot = deployment();
    const h = await harness({
      config: { network: "preprod", origin: ORIGIN, manifestDigest: "ee".repeat(32), legacyManifestDigests: [pilot.manifestDigest] },
    });
    h.chain.dep = deploymentV2();
    h.chain.legacy = [pilot];
    const ctx = await h.connect();
    expect(ctx.body.deployment).toBeNull();
    expect(ctx.body.legacyDeployments).toHaveLength(1);
    expect(ctx.body.legacyDeployments[0]).toMatchObject({ id: "dep-1", writeMode: "open" });
    const b = await h.bind();
    expect((await h.call("POST", "/api/v1/intents", h.order(b.body.bindingId), { "idempotency-key": uuid(1) })).status).toBe(201);
    expect((await h.call("POST", "/api/v1/intents", orderV2(b.body.bindingId), { "idempotency-key": uuid(2) })).body.code).toBe("release_digest_changed");
  });

  it("without older releases a failing reader still fails closed as before", async () => {
    const h = await harness();
    h.chain.depDown = true;
    const ctx = await h.connect();
    expect(ctx.body.deployment).toBeNull();
    expect(ctx.body.service.writeMode).toBe("disabled");
    expect(ctx.body).not.toHaveProperty("legacyDeployments");
  });

  it("reads route each draw to the release whose policy holds it", async () => {
    const h = await twoReleases();
    const v2 = await h.call("GET", `/api/v1/draws/${DRAW}`);
    expect(v2.body).toMatchObject({ deploymentId: "dep-2", stateRef: ROOT2, admissibleActions: ["order"] });
    h.chain.draw = { ...h.chain.draw, deploymentId: "dep-1", stateRef: ROOT };
    const v1 = await h.call("GET", `/api/v1/draws/${DRAW}`);
    expect(v1.body).toMatchObject({ deploymentId: "dep-1", stateRef: ROOT, admissibleActions: ["order"] });
    const list = await h.call("GET", "/api/v1/draws?deploymentId=dep-1");
    expect(list.status).toBe(200);
    expect(list.body.items[0].deploymentId).toBe("dep-1");
  });

  it("refuses to build or sign a transaction that touches the other release", async () => {
    const h = await twoReleases();
    await h.connect();
    const b = await h.bind();
    // Paying the pilot's script from a V2 quote.
    h.builder.override = { outputs: [{ addressHex: "70" + POLICY, lovelace: "8000000", assets: {} }] };
    const payPilot = await h.call("POST", "/api/v1/intents", orderV2(b.body.bindingId), { "idempotency-key": uuid(1) });
    expect(payPilot.body.code).toBe("release_digest_changed");
    // Carrying a pilot token.
    h.builder.override = { outputs: [{ addressHex: ADDR, lovelace: "3000000", assets: { [POLICY + "00".repeat(32)]: "1" } }] };
    const token = await h.call("POST", "/api/v1/intents", orderV2(b.body.bindingId), { "idempotency-key": uuid(2) });
    expect(token.body.code).toBe("release_digest_changed");
    // Spending an output at the pilot's script (its pot).
    h.builder.override = { inputs: [U1, ROOT], outputs: [{ addressHex: "70" + POLICY2, lovelace: "8000000", assets: {} }] };
    const spendPilot = await h.call("POST", "/api/v1/intents", orderV2(b.body.bindingId), { "idempotency-key": uuid(3) });
    expect(spendPilot.body.code).toBe("release_digest_changed");
    expect(h.submitter.sent).toHaveLength(0);
  });

  it("a quote built for one manifest is never signed after that release changes under the same ID", async () => {
    const h = await twoReleases();
    await h.connect();
    const b = await h.bind();
    const q = await h.call("POST", "/api/v1/intents", orderV2(b.body.bindingId), { "idempotency-key": uuid(1) });
    expect(q.status).toBe(201);
    h.chain.utxos.set(`${"5a".repeat(32)}#0`, out("70" + "38".repeat(28), "3000000", false));
    h.chain.dep = deploymentV2({ scriptRefs: [`${"5a".repeat(32)}#0`] });
    const w = await h.call("POST", `/api/v1/intents/${q.body.id}/witness`, { bodyHash: q.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(1) });
    expect(w.status).toBe(412);
    expect(w.body.code).toBe("release_digest_changed");
    expect(h.submitter.sent).toHaveLength(0);
  });

  it("positions merge the pilot's exits, tagged with their release", async () => {
    const h = await twoReleases();
    h.chain.positionsBy["dep-2"] = { orders: [{ ref: ROOT2, drawId: DRAW, actions: ["cancel", "fill"] }], receipts: [], creatorDraws: [], past: [], nextCursor: null };
    h.chain.positionsBy["dep-1"] = { orders: [{ ref: U1, drawId: "0e".repeat(24), actions: ["cancel", "fill"] }], receipts: [{ ref: U2, actions: ["refund", "claim"] }], creatorDraws: [], past: [], nextCursor: null };
    await h.connect();
    const b = await h.bind();
    const p = await h.call("POST", "/api/v1/wallet/positions", { bindingId: b.body.bindingId });
    expect(p.status).toBe(200);
    expect(p.body.orders).toEqual([
      { ref: ROOT2, drawId: DRAW, deploymentId: "dep-2", actions: ["cancel", "fill"] },
      { ref: U1, drawId: "0e".repeat(24), deploymentId: "dep-1", actions: ["cancel", "fill"] },
    ]);
    expect(p.body.receipts).toEqual([{ ref: U2, deploymentId: "dep-1", actions: ["refund", "claim"] }]);
    expect(p.body.nextCursor).toBeNull();
  });

  it("positions page through every release by a pinned cursor and never truncate", async () => {
    const h = await twoReleases();
    const v1d = deployment().manifestDigest;
    const v2d = deploymentV2().manifestDigest;
    const page = (ref: string, next: string | null) => ({ orders: [{ ref, drawId: DRAW, actions: ["cancel"] }], receipts: [], creatorDraws: [], past: [], nextCursor: next });
    h.chain.positionsBy["dep-2"] = page(`${"c1".repeat(32)}#0`, "10");
    h.chain.positionsBy["dep-2@10"] = page(`${"c2".repeat(32)}#0`, null);
    h.chain.positionsBy["dep-1"] = page(`${"c3".repeat(32)}#0`, "10");
    h.chain.positionsBy["dep-1@10"] = page(`${"c4".repeat(32)}#0`, null);
    await h.connect();
    const b = await h.bind();
    const refs: string[] = [];
    let cursor: string | undefined;
    const cursors: string[] = [];
    for (let i = 0; i < 5; i++) {
      const p = await h.call("POST", "/api/v1/wallet/positions", { bindingId: b.body.bindingId, ...(cursor ? { cursor } : {}) });
      expect(p.status).toBe(200);
      refs.push(...p.body.orders.map((o: { ref: string; deploymentId: string }) => `${o.deploymentId}:${o.ref.slice(0, 4)}`));
      if (!p.body.nextCursor) break;
      cursor = p.body.nextCursor;
      cursors.push(cursor!);
    }
    // Every page of both releases, in order; the V2 tail and the pilot head share a page.
    expect(refs).toEqual(["dep-2:c1c1", "dep-2:c2c2", "dep-1:c3c3", "dep-1:c4c4"]);
    expect(cursors.map((c) => decodePositionsCursor(c))).toEqual([{ digest: v2d.slice(0, 16), inner: "10" }, { digest: v1d.slice(0, 16), inner: "10" }]);
    expect(h.chain.positionQueries.map((q) => `${q.deploymentId}@${q.cursor ?? ""}`)).toEqual(["dep-2@", "dep-2@10", "dep-1@", "dep-1@10"]);
    // A cursor for a release that is no longer served, or a forged one, fails clearly.
    h.chain.legacy = [];
    const gone = await h.call("POST", "/api/v1/wallet/positions", { bindingId: b.body.bindingId, cursor: cursors[1] });
    expect(gone.status).toBe(412);
    expect(gone.body.code).toBe("release_digest_changed");
    const forged = await h.call("POST", "/api/v1/wallet/positions", { bindingId: b.body.bindingId, cursor: "10" });
    expect(forged.status).toBe(400);
    // A reader cursor too long to carry is a service error, not a shorter list.
    expect(() => encodePositionsCursor(v2d, "x".repeat(200))).toThrow();
  });
});

describe("logging", () => {
  it("never logs witnesses, addresses, nonces or raw IDs", async () => {
    const h = await harness();
    h.chain.tip = TIP + 1000n; // contribution phase [C, M)
    h.clock.ms += 1000_000;
    await h.connect();
    const b = await h.bind();
    const i = await h.call("POST", "/api/v1/intents", { ...h.order(b.body.bindingId), action: "contribute", params: { drawId: DRAW, nonceHex32: NONCE } }, { "idempotency-key": uuid(1) });
    expect(i.status).toBe(201);
    const w = await h.call("POST", `/api/v1/intents/${i.body.id}/witness`, { bodyHash: i.body.bodyHash, witnessSetCbor: WITNESS }, { "idempotency-key": uuid(1) });
    expect(w.status).toBe(202);
    const text = JSON.stringify(h.logs);
    for (const secret of [NONCE, WITNESS, ADDR, b.body.bindingId, i.body.id, h.session.csrf, DRAW]) expect(text).not.toContain(secret);
    expect(h.logs.map((l) => l.route)).toContain("POST /api/v1/intents/:id/witness");
    expect(h.logs.find((l) => l.route === "POST /api/v1/intents")?.action).toBe("contribute");
    // The reference script carrier is re-resolved before delivery.
    expect(h.chain.resolved.some((refs) => refs.includes(SCRIPT_REF))).toBe(true);
  });
});
