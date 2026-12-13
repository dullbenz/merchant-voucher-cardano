// TEST-ONLY: checks the synthetic Steel Draw API v1 fixtures against the
// wire contract's formatting rules. Offline and deterministic.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { SLOT_CONFIG_NETWORK, slotToBeginUnixTime } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

// @ts-expect-error untyped .mjs test helper
import { DATA_FILES, FIXTURE_DIR, fixtures, isoToSlot, loadFixture, slotToIso, slotToPosix } from "./index.mjs";
// @ts-expect-error untyped .mjs test helper
import { buildFixtures, serialize } from "./generate.mjs";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };
type Fixture = {
  testOnly: true; note: string; name: string; method: string; route: string; path: string; status: number;
  remark?: string; requestHeaders?: Record<string, string>; request?: Obj; responseHeaders?: Record<string, string>; body: Obj;
};

const files = readdirSync(FIXTURE_DIR).filter((f: string) => f.endsWith(".json")).sort();
const all: Fixture[] = (fixtures as { name: string }[]).map((f) => loadFixture(f.name));
const ok = all.filter((f) => f.status < 400);
const errors = all.filter((f) => f.status >= 400);

const DEC = /^(0|[1-9][0-9]*)$/;
const HEX = /^([0-9a-f]{2})*$/;
const REF = /^[0-9a-f]{64}#\d+$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ENVELOPE = ["code", "message", "requestId", "retryable", "recovery", "latestRef", "txHash"];
const ENVELOPE_REQUIRED = ["code", "message", "requestId", "retryable", "recovery"];
const FORBIDDEN = ["mainnet", "api key", "apikey", "api_key", "dmtr_", "mnemonic", "skey", "project_id", "blockfrost", "http://", "https://"];

// Closed union of intent params (wire contract v1).
const PARAMS: Record<string, string[]> = {
  create: ["presetId", "creatorSeedRef"],
  order: ["drawId", "qty"],
  fill: ["drawId", "orderRef"],
  cancel: ["drawId", "orderRef"],
  contribute: ["drawId", "nonceHex32"],
  claim: ["drawId", "receiptRef", "unit"],
  refund: ["drawId", "receiptRef", "unit"],
  close: ["drawId", "nodeRef"],
  reclaim: ["drawId", "potRef"],
  burnLosing: ["drawId", "receiptRef", "unit"],
};

/** Walk every (key, value, parent) pair under a value. */
function walk(v: Json, visit: (key: string, value: Json, parent: Obj) => void) {
  if (Array.isArray(v)) v.forEach((x) => walk(x, visit));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      visit(k, x, v);
      walk(x, visit);
    }
  }
}
const keys = (o: object) => Object.keys(o).sort();
const scan = (f: Fixture) => ({ request: f.request ?? null, body: f.body }) as unknown as Json;

describe("fixture set", () => {
  it("every file parses as JSON and is labelled test-only", () => {
    expect(files.length).toBeGreaterThan(90);
    for (const file of files) {
      const parsed = JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8"));
      expect(parsed.testOnly, file).toBe(true);
      expect(parsed.note, file).toMatch(/TEST-ONLY/);
    }
  });

  it("is exactly what generate.mjs produces (deterministic, no hand edits)", () => {
    const { fixtures: generated, transitions } = buildFixtures();
    const names = Object.keys(generated).sort();
    expect(names).toEqual((fixtures as { name: string }[]).map((f) => f.name));
    for (const n of names) {
      expect(readFileSync(join(FIXTURE_DIR, `${n}.json`), "utf8"), n).toBe(serialize(generated[n]));
    }
    expect(readFileSync(join(FIXTURE_DIR, "state-transitions.json"), "utf8")).toBe(serialize(transitions));
    expect(DATA_FILES).toEqual(["state-transitions"]);
  });

  it("lists route, method and status for every fixture; names match files", () => {
    for (const f of all) {
      expect(f.route, f.name).toMatch(/^\/api\/v1\//);
      expect(f.path, f.name).toMatch(/^\/api\/v1\//);
      expect(["GET", "POST"], f.name).toContain(f.method);
      expect(Number.isInteger(f.status), f.name).toBe(true);
      expect(f.name.split(".")[1], f.name).toBe(String(f.status));
    }
  });

  it("covers every contract error status", () => {
    const statuses = new Set(errors.map((f) => f.status));
    for (const s of [400, 403, 404, 409, 410, 412, 413, 422, 429, 503]) expect(statuses.has(s), String(s)).toBe(true);
    expect(errors.some((f) => f.body.code === "idempotency_payload_changed" && f.status === 409)).toBe(true);
  });

  it("covers every intent action in the closed union", () => {
    const actions = all.filter((f) => f.route === "/api/v1/intents" && f.status === 201).map((f) => f.request!.action);
    expect([...actions].sort()).toEqual(Object.keys(PARAMS).sort());
  });
});

describe("success bodies", () => {
  it("carry apiVersion v1 and a requestId", () => {
    for (const f of ok) {
      expect(f.body.apiVersion, f.name).toBe("v1");
      expect(f.body.requestId, f.name).toMatch(/^req_test_\d{4}$/);
    }
  });

  it("carry deploymentId whenever a deployment is resolved", () => {
    for (const f of ok) {
      const unresolved = f.name === "context.200.no-manifest";
      if (unresolved) {
        expect(f.body.deployment, f.name).toBeNull();
        expect("deploymentId" in f.body, f.name).toBe(false);
      } else expect(f.body.deploymentId, f.name).toMatch(/^dep_test_/);
    }
  });

  it("have the documented top-level fields per route", () => {
    const shapes: Record<string, string[]> = {
      "GET /api/v1/context": ["identity", "tip", "deployment", "service"],
      "POST /api/v1/wallet/check": ["bindingId", "expiresAt", "networkState", "matchedRefs", "verifiedAvailable", "complete", "collateralState", "tip"],
      "GET /api/v1/draws": ["items", "nextCursor", "tip"],
      "GET /api/v1/draws/:id": ["id", "deploymentId", "stateRef", "terms", "phase", "issued", "prizeLovelace", "closeSlot", "sealEnd", "refundAt", "contributions", "verification", "admissibleActions", "historyCursor", "tip"],
      "POST /api/v1/wallet/positions": ["orders", "receipts", "creatorDraws", "past", "nextCursor", "asOf"],
      "POST /api/v1/intents": ["id", "action", "bodyHash", "unsignedTxCbor", "requiredSigners", "inputs", "outputs", "expectedEffects", "feeLovelace", "totalCollateral", "collateralReturn", "walletNet", "validFrom", "validUntil", "expiresAt", "tip", "manifestDigest"],
      "POST /api/v1/intents/:id/witness": ["id", "txHash", "status", "statusUrl"],
      "GET /api/v1/intents/:id": ["id", "txHash", "status", "validUntil", "inclusion", "validContract", "effects", "lastCheckedAt", "recovery"],
      "GET /api/v1/tx/:hash": ["txHash", "status", "validUntil", "inclusion", "validContract", "effects", "lastCheckedAt", "recovery"],
      "POST /api/v1/jobs": ["jobId", "phase", "statusUrl"],
      "GET /api/v1/jobs/:id": ["jobId", "phase", "lastConfirmedHash", "nextAction", "nextEligible", "terminalReason"],
    };
    const optional: Record<string, string[]> = { "GET /api/v1/draws/:id": ["winner"], "GET /api/v1/jobs/:id": ["drawId", "checkedAt", "statusText", "timeout", "permissionlessPath"] };
    for (const f of ok) {
      const route = `${f.method} ${f.route}`;
      const want = shapes[route];
      expect(want, route).toBeDefined();
      const meta = ["apiVersion", "requestId", "deploymentId"];
      const got = keys(f.body).filter((k) => !meta.includes(k) && !(optional[route] ?? []).includes(k));
      expect(got, f.name).toEqual([...new Set(want.filter((k) => k !== "deploymentId"))].sort());
      if (route === "GET /api/v1/tx/:hash") expect("id" in f.body, f.name).toBe(false);
    }
  });

  it("GET /context reports the pinned Preprod identity", () => {
    for (const f of ok.filter((x) => x.route === "/api/v1/context")) {
      const id = f.body.identity as Obj;
      expect(id.magic).toBe(1);
      expect(id.systemStart).toBe("2022-06-01T00:00:00Z");
      expect(Date.parse(id.systemStart as string) / 1000).toBe(1654041600);
      expect((id.pinnedBlock as Obj).height).toBe(5500000);
    }
  });

  it("intent requests use the exact closed union and amounts balance", () => {
    for (const f of ok.filter((x) => x.route === "/api/v1/intents")) {
      const req = f.request!;
      expect(keys(req), f.name).toEqual(["action", "bindingId", "deploymentId", "expectedRefs", "maxFeeLovelace", "params"]);
      expect(keys(req.params as Obj), f.name).toEqual([...PARAMS[req.action as string]].sort());
      expect(f.requestHeaders!["Idempotency-Key"], f.name).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const b = f.body;
      expect(b.action).toBe(req.action);
      // Ledger value balance (lovelace): spent inputs = outputs + fee.
      const spent = (b.inputs as Obj[]).filter((i) => i.kind === "spend").reduce((s, i) => s + BigInt(i.lovelace as string), 0n);
      const outs = (b.outputs as Obj[]).reduce((s, o) => s + BigInt(o.lovelace as string), 0n);
      expect(spent, f.name).toBe(outs + BigInt(b.feeLovelace as string));
      expect(BigInt(b.feeLovelace as string) <= BigInt(req.maxFeeLovelace as string), f.name).toBe(true);
      // Validity interval [validFrom, validUntil): at most 180 slots, at least 60 of headroom.
      const width = Number(b.validUntil) - Number(b.validFrom);
      expect(width, f.name).toBeGreaterThanOrEqual(60);
      expect(width, f.name).toBeLessThanOrEqual(180);
      expect(b.expiresAt, f.name).toBe(slotToIso(b.validUntil));
      expect(Number((b.tip as Obj).slot) <= Number(b.validFrom), f.name).toBe(true);
    }
  });

  it("witness responses share the intent's idempotency key and body hash", () => {
    const order = loadFixture("intents.201.order") as Fixture;
    for (const f of ok.filter((x) => x.route === "/api/v1/intents/:id/witness")) {
      expect(f.requestHeaders!["Idempotency-Key"]).toBe(order.requestHeaders!["Idempotency-Key"]);
      expect(f.request!.bodyHash).toBe(order.body.bodyHash);
      expect(f.body.txHash).toBe(order.body.bodyHash);
    }
    const a = loadFixture("witness.202.accepted").body;
    const d = loadFixture("witness.202.duplicate-replay").body;
    expect({ ...d, requestId: a.requestId }).toEqual(a);
  });

  it("confirmed means depth >= 3 with valid contract; included is depth 1", () => {
    for (const f of ok.filter((x) => x.body.status === "confirmed")) {
      expect(((f.body.inclusion as Obj).depth as number) >= 3, f.name).toBe(true);
      expect(f.body.validContract, f.name).toBe(true);
    }
    expect((loadFixture("intent-status.200.included-depth-1").body.inclusion as Obj).depth).toBe(1);
    expect(loadFixture("intent-status.200.script-failure-collateral-consumed").body.validContract).toBe(false);
  });

  it("draw schedules follow the pilot terms (C aligned, M = C + 180, R = C + 7200)", () => {
    for (const f of ok.filter((x) => x.route === "/api/v1/draws/:id")) {
      const s = (f.body.terms as Obj).schedule as Obj;
      const L = Number((s.createLowerBound as Obj).slot);
      const C = Number((s.close as Obj).slot);
      expect(C % 60, f.name).toBe(0);
      expect(C - L, f.name).toBeGreaterThanOrEqual(900);
      expect(C - L, f.name).toBeLessThan(960);
      expect(Number(f.body.closeSlot)).toBe(C);
      expect(Number(f.body.sealEnd)).toBe(C + 180);
      expect(Number(f.body.refundAt)).toBe(C + 7200);
      expect(f.body.prizeLovelace).toBe(String(3_000_000 + 5_000_000 * (f.body.issued as number)));
      expect((f.body.issued as number) <= 8).toBe(true);
      expect((f.body.admissibleActions as Obj[]).filter((a) => a.primary).length <= 1, f.name).toBe(true);
    }
  });
});

describe("error envelopes", () => {
  it("have exactly the allowed envelope keys", () => {
    for (const f of errors) {
      for (const k of Object.keys(f.body)) expect(ENVELOPE, `${f.name}: ${k}`).toContain(k);
      for (const k of ENVELOPE_REQUIRED) expect(k in f.body, `${f.name}: ${k}`).toBe(true);
      expect(typeof f.body.code).toBe("string");
      expect(typeof f.body.message).toBe("string");
      expect(typeof f.body.retryable).toBe("boolean");
      expect(f.body.requestId).toMatch(/^req_test_\d{4}$/);
    }
  });

  it("429 carries Retry-After", () => {
    for (const f of errors.filter((x) => x.status === 429)) expect(f.responseHeaders?.["Retry-After"], f.name).toMatch(DEC);
  });
});

describe("value formats", () => {
  const slotKey = (k: string) => /slot/i.test(k) || ["validFrom", "validUntil", "sealEnd", "refundAt"].includes(k);
  const lovelaceKey = (k: string) => /lovelace/i.test(k) || k === "totalCollateral";
  const hash56Key = (k: string) => ["creatorKeyHash", "policyId", "scriptHash", "owner"].includes(k);
  const hash64Key = (k: string) =>
    (/hash$/i.test(k) && !hash56Key(k)) || ["manifestDigest", "valueDigest", "nonceHex32"].includes(k);
  const refKey = (k: string) => k === "ref" || /Ref$/.test(k);
  const refsKey = (k: string) => /Refs$/.test(k);
  const isoKey = (k: string) => /At$/.test(k) || ["at", "asOf", "systemStart"].includes(k);
  const isPoint = (v: Json) =>
    !!v && typeof v === "object" && !Array.isArray(v) && keys(v).join() === "at,slot" && DEC.test(v.slot as string);
  const hexKey = (k: string) => /Hex$/.test(k) || /Cbor$/.test(k);

  it("slots, lovelace and quantities are unsigned decimal strings", () => {
    for (const f of all) {
      walk(scan(f), (k, v) => {
        if (slotKey(k) || lovelaceKey(k) || k === "quantity") {
          if (v === null || isPoint(v)) return; // {slot, at} points are checked below
          expect(typeof v, `${f.name}: ${k}`).toBe("string");
          expect(v, `${f.name}: ${k}`).toMatch(DEC);
        }
      });
    }
  });

  it("hashes are lowercase hex of the right length", () => {
    for (const f of all) {
      walk(scan(f), (k, v, parent) => {
        if (v === null) return;
        if (hash64Key(k)) expect(v, `${f.name}: ${k}`).toMatch(/^[0-9a-f]{64}$/);
        if (hash56Key(k) && !(k === "owner" && ["wallet", "script"].includes(v as string))) expect(v, `${f.name}: ${k}`).toMatch(/^[0-9a-f]{56}$/);
        if (k === "requiredSigners") for (const s of v as Json[]) expect(s, `${f.name}: ${k}`).toMatch(/^[0-9a-f]{56}$/);
        if (k === "unit") expect(v, `${f.name}: unit`).toMatch(/^[0-9a-f]{56}([0-9a-f]{2}){0,32}$/);
        if (hexKey(k)) expect(v, `${f.name}: ${k}`).toMatch(HEX);
        if (k === "id" && "txHash" in parent && parent.id === v) expect(v).not.toMatch(/^[0-9a-f]{64}$/); // ids are opaque
      });
    }
  });

  it("refs match <64 hex>#<index>", () => {
    for (const f of all) {
      walk(scan(f), (k, v) => {
        if (refKey(k) && v !== null) expect(v, `${f.name}: ${k}`).toMatch(REF);
        if (refsKey(k)) for (const r of v as Json[]) expect(r, `${f.name}: ${k}`).toMatch(REF);
      });
    }
  });

  it("dates are ISO-8601 UTC and every {slot, at} pair agrees with the slot helper", () => {
    for (const f of all) {
      walk(scan(f), (k, v, parent) => {
        if (isoKey(k) && !slotKey(k) && v !== null && !isPoint(v)) expect(v, `${f.name}: ${k}`).toMatch(ISO);
        if (k === "at" && "slot" in parent) expect(slotToIso(parent.slot), `${f.name}: at`).toBe(v);
        if (k === "tip") {
          const t = v as Obj;
          const lag = Date.parse(t.observedAt as string) / 1000 - slotToPosix(t.slot);
          expect(lag, `${f.name}: tip lag`).toBeGreaterThanOrEqual(0);
          if (f.name !== "context.200.stale-tip") expect(lag, `${f.name}: tip lag`).toBeLessThanOrEqual(60);
        }
      });
    }
  });

  it("the slot helper agrees with the pinned Mesh Preprod slot config", () => {
    for (const s of [86400, 1_000_000, 141_484_500, 200_000_000]) {
      expect(slotToPosix(String(s)) * 1000).toBe(slotToBeginUnixTime(s, SLOT_CONFIG_NETWORK.preprod));
      expect(isoToSlot(slotToIso(String(s)))).toBe(String(s));
    }
    expect(slotToPosix("0")).toBe(1654041600);
  });

  it("contains no secrets, provider URLs or other-network markers", () => {
    for (const file of files) {
      const text = readFileSync(join(FIXTURE_DIR, file), "utf8").toLowerCase();
      for (const bad of FORBIDDEN) expect(text.includes(bad), `${file}: ${bad}`).toBe(false);
      expect(text, file).not.toMatch(/addr1|addr_test1|stake1|ed25519_sk|xprv/);
    }
  });
});

describe("state-transitions.json", () => {
  const st = loadFixture("state-transitions");
  for (const machine of ["intentLifecycle", "drawPhases", "jobPhases"]) {
    it(`${machine} transitions only reference declared states`, () => {
      const m = st[machine];
      const states = new Set((m.states as (string | { state: string })[]).map((s) => (typeof s === "string" ? s : s.state)));
      for (const t of m.transitions) {
        expect(states.has(t.from), `${machine}: ${t.from}`).toBe(true);
        expect(states.has(t.to), `${machine}: ${t.to}`).toBe(true);
        expect(typeof t.event).toBe("string");
      }
    });
  }

  it("every status/phase used by a fixture is a declared state", () => {
    const intentStates = new Set(st.intentLifecycle.states.map((s: { state: string }) => s.state));
    const drawStates = new Set(st.drawPhases.states.map((s: { state: string }) => s.state));
    const jobStates = new Set(st.jobPhases.states);
    for (const f of ok) {
      if (["/api/v1/intents/:id", "/api/v1/tx/:hash", "/api/v1/intents/:id/witness"].includes(f.route)) expect(intentStates.has(f.body.status), f.name).toBe(true);
      if (f.route === "/api/v1/draws/:id") expect(drawStates.has(f.body.phase), f.name).toBe(true);
      if (f.route === "/api/v1/draws") for (const i of f.body.items as Obj[]) expect(drawStates.has(i.phase), f.name).toBe(true);
      if (f.route.startsWith("/api/v1/jobs")) expect(jobStates.has(f.body.phase), f.name).toBe(true);
    }
    for (const f of all) if (f.body.recovery != null) expect(st.recoveryCodes, f.name).toContain(f.body.recovery);
  });
});
