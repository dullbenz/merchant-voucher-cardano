// Durable service state: intents (with their tx tracking), signed payloads and
// the delivery outbox, idempotency records, job records and leases.
//
// The interface is transactional: `commit(ops, guard)` applies every op or
// none, and `guard` runs against the same state the ops are applied to, so a
// check-then-write (idempotency insert, lease acquire, "persist the signed
// payload and its outbox entry before delivery") is a single atomic step.
//
// Two implementations:
//   • MemoryStore — for tests and as the in-process index of the file store;
//   • FileStore — an append-only JSON-lines journal. Each commit is one line,
//     written with a single write() and fsync()ed before commit() resolves; on
//     open the journal is replayed. A torn final line (crash mid-write) is
//     discarded and truncated, so a commit is either entirely present or
//     entirely absent. One process owns a journal (single writer); there is
//     no compaction yet.
import { closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

import type { TxTrack } from "./lifecycle.js";
import type { Output } from "./ports.js";
import type { UserAction } from "./schema.js";

export type IntentRecord = {
  id: string;
  sessionId: string;
  deploymentId: string;
  /** The release digest the body was built against; signing is refused if the release changed. Absent in older journal records. */
  manifestDigest?: string;
  /** The checked outputs of the built body, re-checked against every served release before signing. */
  outputs?: Output[];
  action: UserAction;
  /** Validated params as received. Never logged. */
  params: Record<string, unknown>;
  idempotencyKey: string;
  bindingId: string;
  bodyHash: string;
  unsignedTxCbor: string;
  requiredSigners: string[];
  inputs: string[];
  /** expectedEffects.drawId: the draw acted on (the new draw for create). Absent in older journal records. */
  drawId?: string;
  /** The client's expectedRefs, as validated at quote time. */
  expectedRefs?: string[];
  /** Reference inputs re-resolved before delivery (reference scripts, Settings for create, the pot for refund/burnLosing). */
  referenceRefs?: string[];
  /** Inclusive lower slot. */
  validFrom: string;
  /** Exclusive upper slot. */
  validUntil: string;
  /** ISO time after which the unsigned quote is unusable. */
  expiresAt: string;
  createdAt: string;
  tx: TxTrack;
};

export type SignedPayload = {
  txHash: string;
  intentId: string;
  signedTxCbor: string;
  persistedAt: string;
};

export type OutboxEntry = {
  txHash: string;
  intentId: string;
  state: "pending" | "delivered" | "closed";
  attempts: number;
  lastAttemptAt: string | null;
  lastResult: "accepted" | "rejected" | "unknown" | null;
};

export type IdempotencyRecord = {
  scope: string;
  digest: string;
  status: number;
  body: unknown;
  createdAt: string;
};

export type Lease = { resource: string; owner: string; expiresAtMs: number };

export type JobRecord = {
  jobId: string;
  deploymentId: string;
  drawId: string;
  task: "advance";
  phase: "queued" | "running" | "waiting" | "done" | "failed";
  lastConfirmedHash: string | null;
  next: { action: string; eligibleAt: string } | null;
  terminalReason: string | null;
  createdAt: string;
};

export type StoreOp =
  | { t: "intent"; v: IntentRecord }
  | { t: "signed"; v: SignedPayload }
  | { t: "outbox"; v: OutboxEntry }
  | { t: "idem"; v: IdempotencyRecord }
  | { t: "job"; v: JobRecord }
  | { t: "lease"; v: Lease }
  | { t: "leaseRelease"; resource: string; owner: string };

/** Synchronous reads over one consistent state. */
export interface StoreView {
  intent(id: string): IntentRecord | undefined;
  intentByTx(txHash: string): IntentRecord | undefined;
  /** The intent quoted with this body hash, signed or not (a Cardano tx hash is its body hash). */
  intentByBodyHash(bodyHash: string): IntentRecord | undefined;
  intentsBySession(sessionId: string): IntentRecord[];
  signed(txHash: string): SignedPayload | undefined;
  outbox(txHash: string): OutboxEntry | undefined;
  pendingOutbox(): OutboxEntry[];
  idempotency(scope: string): IdempotencyRecord | undefined;
  job(jobId: string): JobRecord | undefined;
  jobsByDraw(drawId: string): JobRecord[];
  lease(resource: string): Lease | undefined;
}

export type CommitResult = { ok: true } | { ok: false; reason: string };
/** Return true to commit, or a reason string to abort without writing. */
export type Guard = (v: StoreView) => true | string;

export interface ServiceStore {
  read<T>(fn: (v: StoreView) => T): Promise<T>;
  commit(ops: StoreOp[], guard?: Guard): Promise<CommitResult>;
  close(): Promise<void>;
}

const clone = <T>(x: T): T => structuredClone(x);

export class MemoryStore implements ServiceStore, StoreView {
  private intents = new Map<string, IntentRecord>();
  private byTx = new Map<string, string>();
  private byBody = new Map<string, string>();
  private signedP = new Map<string, SignedPayload>();
  private outboxE = new Map<string, OutboxEntry>();
  private idem = new Map<string, IdempotencyRecord>();
  private jobs = new Map<string, JobRecord>();
  private leases = new Map<string, Lease>();

  // ---- StoreView (returns copies so callers cannot mutate state in place)
  intent(id: string) {
    const r = this.intents.get(id);
    return r && clone(r);
  }
  intentByTx(txHash: string) {
    const id = this.byTx.get(txHash);
    return id === undefined ? undefined : this.intent(id);
  }
  intentByBodyHash(bodyHash: string) {
    const id = this.byBody.get(bodyHash);
    return id === undefined ? undefined : this.intent(id);
  }
  intentsBySession(sessionId: string) {
    return [...this.intents.values()].filter((i) => i.sessionId === sessionId).map(clone);
  }
  signed(txHash: string) {
    const r = this.signedP.get(txHash);
    return r && clone(r);
  }
  outbox(txHash: string) {
    const r = this.outboxE.get(txHash);
    return r && clone(r);
  }
  pendingOutbox() {
    return [...this.outboxE.values()].filter((o) => o.state === "pending").map(clone);
  }
  idempotency(scope: string) {
    const r = this.idem.get(scope);
    return r && clone(r);
  }
  job(jobId: string) {
    const r = this.jobs.get(jobId);
    return r && clone(r);
  }
  jobsByDraw(drawId: string) {
    return [...this.jobs.values()].filter((j) => j.drawId === drawId).map(clone);
  }
  lease(resource: string) {
    const r = this.leases.get(resource);
    return r && clone(r);
  }

  // ---- ServiceStore
  async read<T>(fn: (v: StoreView) => T): Promise<T> {
    return fn(this);
  }

  async commit(ops: StoreOp[], guard?: Guard): Promise<CommitResult> {
    return this.commitSync(ops, guard);
  }

  /** Check, persist (subclass hook), then apply — synchronously, so nothing interleaves. */
  protected commitSync(ops: StoreOp[], guard?: Guard): CommitResult {
    if (guard) {
      const g = guard(this);
      if (g !== true) return { ok: false, reason: g };
    }
    this.persist(ops);
    for (const op of ops) this.apply(op);
    return { ok: true };
  }

  /** Durability hook; the memory store keeps nothing. */
  protected persist(_ops: StoreOp[]): void {}

  protected apply(op: StoreOp): void {
    switch (op.t) {
      case "intent":
        this.intents.set(op.v.id, clone(op.v));
        if (op.v.tx.txHash) this.byTx.set(op.v.tx.txHash, op.v.id);
        this.byBody.set(op.v.bodyHash, op.v.id);
        break;
      case "signed":
        this.signedP.set(op.v.txHash, clone(op.v));
        break;
      case "outbox":
        this.outboxE.set(op.v.txHash, clone(op.v));
        break;
      case "idem":
        this.idem.set(op.v.scope, clone(op.v));
        break;
      case "job":
        this.jobs.set(op.v.jobId, clone(op.v));
        break;
      case "lease":
        this.leases.set(op.v.resource, clone(op.v));
        break;
      case "leaseRelease": {
        const l = this.leases.get(op.resource);
        if (l && l.owner === op.owner) this.leases.delete(op.resource);
        break;
      }
    }
  }

  async close(): Promise<void> {}
}

export class FileStore extends MemoryStore {
  private fd: number;
  private seq = 0;

  private constructor(readonly path: string) {
    super();
    const fresh = !existsSync(path);
    mkdirSync(dirname(path), { recursive: true });
    if (!fresh) this.replay();
    this.fd = openSync(path, "a", 0o600);
    if (fresh) {
      fsyncSync(this.fd);
      fsyncDir(dirname(path));
    }
  }

  /** Open (creating if needed) and replay the journal at `path`. */
  static open(path: string): FileStore {
    return new FileStore(path);
  }

  private replay(): void {
    const buf = readFileSync(this.path);
    let offset = 0;
    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) break; // torn final line: never acknowledged, drop it
      const line = buf.subarray(offset, nl).toString("utf8");
      let entry: { seq: number; ops: StoreOp[] };
      try {
        entry = JSON.parse(line);
      } catch {
        throw new Error(`journal ${this.path}: corrupt entry at byte ${offset}`);
      }
      for (const op of entry.ops) this.apply(op);
      this.seq = entry.seq;
      offset = nl + 1;
    }
    if (offset < buf.length) {
      const fd = openSync(this.path, "r+");
      try {
        ftruncateSync(fd, offset);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  }

  protected override persist(ops: StoreOp[]): void {
    const line = Buffer.from(JSON.stringify({ seq: this.seq + 1, ops }) + "\n", "utf8");
    let written = 0;
    while (written < line.length) written += writeSync(this.fd, line, written, line.length - written);
    fsyncSync(this.fd);
    this.seq += 1;
  }

  override async close(): Promise<void> {
    closeSync(this.fd);
  }
}

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some platforms refuse fsync on a directory; the file itself is synced.
  }
}

// ---- Higher-level atomic operations ---------------------------------------------

/**
 * Persist the signed payload, its outbox entry and the intent's `signed`
 * state in one commit, before any delivery attempt. Refuses if the intent
 * already has a different signed transaction (a witness is never replaced).
 */
export function persistSignedAndOutbox(
  store: ServiceStore,
  intent: IntentRecord,
  signed: SignedPayload,
): Promise<CommitResult> {
  const outbox: OutboxEntry = {
    txHash: signed.txHash,
    intentId: intent.id,
    state: "pending",
    attempts: 0,
    lastAttemptAt: null,
    lastResult: null,
  };
  return store.commit(
    [
      { t: "signed", v: signed },
      { t: "outbox", v: outbox },
      { t: "intent", v: intent },
    ],
    (v) => {
      const cur = v.intent(intent.id);
      if (!cur) return "unknown intent";
      if (cur.tx.txHash && cur.tx.txHash !== signed.txHash) return "intent already signed";
      if (v.signed(signed.txHash)) return "already persisted";
      return true;
    },
  );
}

/** Acquire `resource` for `owner` unless another owner holds an unexpired lease. */
export async function acquireLease(
  store: ServiceStore,
  resource: string,
  owner: string,
  ttlMs: number,
  nowMs: number,
): Promise<boolean> {
  const r = await store.commit([{ t: "lease", v: { resource, owner, expiresAtMs: nowMs + ttlMs } }], (v) => {
    const l = v.lease(resource);
    return !l || l.owner === owner || l.expiresAtMs <= nowMs ? true : "held";
  });
  return r.ok;
}

export async function releaseLease(store: ServiceStore, resource: string, owner: string): Promise<void> {
  await store.commit([{ t: "leaseRelease", resource, owner }]);
}
