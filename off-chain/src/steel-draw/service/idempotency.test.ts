import { describe, expect, it } from "vitest";

import { ApiError } from "./errors.js";
import { canonicalJson, Idempotency, payloadDigest, scopeKey } from "./idempotency.js";
import { MemoryStore } from "./store.js";

const scope = { deploymentId: "dep", actor: "sess-a", operation: "intent", key: "3b241101-e2bb-4255-8caf-4136c566a962" };
const now = () => "2026-12-13T00:00:00.000Z";

describe("canonical payload digest", () => {
  it("ignores key order at every level, not array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: "x" } })).toBe('{"a":{"c":"x","d":[2,1]},"b":1}');
    expect(payloadDigest({ a: 1, b: { c: 2, d: 3 } })).toBe(payloadDigest({ b: { d: 3, c: 2 }, a: 1 }));
    expect(payloadDigest({ a: [1, 2] })).not.toBe(payloadDigest({ a: [2, 1] }));
    expect(payloadDigest({ a: "1" })).not.toBe(payloadDigest({ a: 1 }));
    expect(payloadDigest({})).toMatch(/^[0-9a-f]{64}$/);
  });

  it("scopes by deployment, actor, operation and key", () => {
    const keys = new Set([
      scopeKey(scope),
      scopeKey({ ...scope, deploymentId: "dep2" }),
      scopeKey({ ...scope, actor: "sess-b" }),
      scopeKey({ ...scope, operation: "job" }),
      scopeKey({ ...scope, key: "00000000-0000-4000-8000-000000000000" }),
    ]);
    expect(keys.size).toBe(5);
  });
});

describe("Idempotency.run", () => {
  it("replays the stored response and runs the effect once", async () => {
    const idem = new Idempotency(new MemoryStore(), now);
    let calls = 0;
    const fn = async () => ({ status: 201, body: { id: `intent-${++calls}` } });
    const first = await idem.run(scope, { a: 1, b: 2 }, fn);
    const second = await idem.run(scope, { b: 2, a: 1 }, fn);
    expect(first).toEqual({ status: 201, body: { id: "intent-1" }, replayed: false });
    expect(second).toEqual({ status: 201, body: { id: "intent-1" }, replayed: true });
    expect(calls).toBe(1);
  });

  it("409s a changed payload under the same key", async () => {
    const idem = new Idempotency(new MemoryStore(), now);
    await idem.run(scope, { a: 1 }, async () => ({ status: 201, body: {} }));
    const err = await idem.run(scope, { a: 2 }, async () => ({ status: 201, body: {} })).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);
    expect(err.code).toBe("idempotency_payload_changed");
  });

  it("does not record failures, so the same key can be retried", async () => {
    const idem = new Idempotency(new MemoryStore(), now);
    await expect(idem.run(scope, { a: 1 }, async () => Promise.reject(new ApiError("contention", "x")))).rejects.toThrow();
    const ok = await idem.run(scope, { a: 1 }, async () => ({ status: 201, body: { ok: true } }));
    expect(ok.replayed).toBe(false);
  });

  it("refuses a concurrent duplicate while the first is in flight", async () => {
    const idem = new Idempotency(new MemoryStore(), now);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = idem.run(scope, { a: 1 }, async () => {
      await gate;
      return { status: 201, body: { n: 1 } };
    });
    const dup = await idem.run(scope, { a: 1 }, async () => ({ status: 201, body: { n: 2 } })).catch((e) => e);
    expect(dup.status).toBe(409);
    release();
    expect((await first).body).toEqual({ n: 1 });
    expect((await idem.run(scope, { a: 1 }, async () => ({ status: 201, body: { n: 3 } }))).body).toEqual({ n: 1 });
  });

  it("commits extra ops atomically with the record", async () => {
    const store = new MemoryStore();
    const idem = new Idempotency(store, now);
    await idem.run(scope, {}, async () => ({
      status: 202,
      body: {},
      ops: [{ t: "lease", v: { resource: "r", owner: "o", expiresAtMs: 1 } }],
    }));
    expect(store.lease("r")?.owner).toBe("o");
    expect(store.idempotency(scopeKey(scope))?.status).toBe(202);
  });
});
