import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { newTrack } from "./lifecycle.js";
import { acquireLease, FileStore, MemoryStore, persistSignedAndOutbox, releaseLease, type IntentRecord } from "./store.js";

const dirs: string[] = [];
function journal(): string {
  const d = mkdtempSync(join(tmpdir(), "steel-draw-store-"));
  dirs.push(d);
  return join(d, "state", "journal.jsonl");
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function intent(id: string): IntentRecord {
  return {
    id,
    sessionId: "s1",
    deploymentId: "dep",
    action: "order",
    params: { drawId: "d1", qty: 1 },
    idempotencyKey: "3b241101-e2bb-4255-8caf-4136c566a962",
    bindingId: "b1",
    bodyHash: "aa".repeat(32),
    unsignedTxCbor: "84a0",
    requiredSigners: [],
    inputs: [`${"cc".repeat(32)}#0`],
    validFrom: "100",
    validUntil: "280",
    expiresAt: "2026-12-13T00:03:00.000Z",
    createdAt: "2026-12-13T00:00:00.000Z",
    tx: { ...newTrack("280"), status: "awaiting_lace" },
  };
}

const signedTrack = (i: IntentRecord, hash: string): IntentRecord => ({ ...i, tx: { ...i.tx, status: "signed", txHash: hash } });

describe("FileStore journal", () => {
  it("survives a restart: intents, signed payload, outbox, idempotency, jobs, leases", async () => {
    const path = journal();
    const a = FileStore.open(path);
    const rec = intent("i1");
    await a.commit([{ t: "intent", v: rec }, { t: "idem", v: { scope: "k", digest: "d", status: 201, body: { id: "i1" }, createdAt: "t" } }]);
    const hash = "bb".repeat(32);
    expect((await persistSignedAndOutbox(a, signedTrack(rec, hash), { txHash: hash, intentId: "i1", signedTxCbor: "84a0ff", persistedAt: "t" })).ok).toBe(true);
    expect(await acquireLease(a, "draw:d1", "worker-1", 60_000, 0)).toBe(true);
    await a.commit([{ t: "job", v: { jobId: "j1", deploymentId: "dep", drawId: "d1", task: "advance", phase: "queued", lastConfirmedHash: null, next: null, terminalReason: null, createdAt: "t" } }]);
    await a.close();

    const b = FileStore.open(path); // simulated restart
    expect(b.intent("i1")?.tx.status).toBe("signed");
    expect(b.intentByTx(hash)?.id).toBe("i1");
    expect(b.signed(hash)?.signedTxCbor).toBe("84a0ff");
    expect(b.pendingOutbox().map((o) => o.txHash)).toEqual([hash]);
    expect(b.idempotency("k")?.body).toEqual({ id: "i1" });
    expect(b.job("j1")?.phase).toBe("queued");
    expect(await acquireLease(b, "draw:d1", "worker-2", 60_000, 1000)).toBe(false); // lease persisted
    expect(await acquireLease(b, "draw:d1", "worker-2", 60_000, 61_000)).toBe(true); // expired
    await b.close();
  });

  it("drops a torn final line (crash mid-write) and keeps appending cleanly", async () => {
    const path = journal();
    const a = FileStore.open(path);
    await a.commit([{ t: "intent", v: intent("i1") }]);
    await a.close();
    appendFileSync(path, '{"seq":2,"ops":[{"t":"intent","v":{"id":"i2"'); // no newline: never acknowledged
    const b = FileStore.open(path);
    expect(b.intent("i1")).toBeDefined();
    expect(b.intent("i2")).toBeUndefined();
    await b.commit([{ t: "intent", v: intent("i3") }]);
    await b.close();
    const c = FileStore.open(path);
    expect(c.intent("i3")).toBeDefined();
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
    await c.close();
  });

  it("refuses to start on a corrupt journal entry in the middle", async () => {
    const path = journal();
    const a = FileStore.open(path);
    await a.commit([{ t: "intent", v: intent("i1") }]);
    await a.close();
    appendFileSync(path, "garbage\n");
    expect(() => FileStore.open(path)).toThrow(/corrupt/);
  });

  it("writes the signed payload and its outbox entry in one journal line", async () => {
    const path = journal();
    const s = FileStore.open(path);
    const rec = intent("i1");
    await s.commit([{ t: "intent", v: rec }]);
    const hash = "bb".repeat(32);
    await persistSignedAndOutbox(s, signedTrack(rec, hash), { txHash: hash, intentId: "i1", signedTxCbor: "84", persistedAt: "t" });
    const last = JSON.parse(readFileSync(path, "utf8").trim().split("\n").at(-1)!);
    expect(last.ops.map((o: { t: string }) => o.t)).toEqual(["signed", "outbox", "intent"]);
    await s.close();
  });
});

describe("guarded commits", () => {
  it("never replaces a signed transaction on an intent", async () => {
    const s = new MemoryStore();
    const rec = intent("i1");
    await s.commit([{ t: "intent", v: rec }]);
    const h1 = "b1".repeat(32);
    const h2 = "b2".repeat(32);
    expect((await persistSignedAndOutbox(s, signedTrack(rec, h1), { txHash: h1, intentId: "i1", signedTxCbor: "84", persistedAt: "t" })).ok).toBe(true);
    const second = await persistSignedAndOutbox(s, signedTrack(rec, h2), { txHash: h2, intentId: "i1", signedTxCbor: "85", persistedAt: "t" });
    expect(second).toEqual({ ok: false, reason: "intent already signed" });
    expect(s.signed(h2)).toBeUndefined();
    expect(s.pendingOutbox()).toHaveLength(1);
  });

  it("a failed guard writes nothing; leases are owner-scoped", async () => {
    const s = new MemoryStore();
    const r = await s.commit([{ t: "intent", v: intent("i1") }], () => "no");
    expect(r).toEqual({ ok: false, reason: "no" });
    expect(s.intent("i1")).toBeUndefined();
    await acquireLease(s, "x", "a", 10, 0);
    await releaseLease(s, "x", "b");
    expect(s.lease("x")?.owner).toBe("a");
    await releaseLease(s, "x", "a");
    expect(s.lease("x")).toBeUndefined();
  });

  it("returns copies, so callers cannot mutate stored state", () => {
    const s = new MemoryStore();
    void s.commit([{ t: "intent", v: intent("i1") }]);
    const got = s.intent("i1")!;
    got.tx.status = "confirmed";
    expect(s.intent("i1")!.tx.status).toBe("awaiting_lace");
  });
});
