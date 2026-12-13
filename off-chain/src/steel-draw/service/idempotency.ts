// Idempotency: uniqueness is (deployment, session/actor, operation, key) plus a
// canonical payload digest. A replay with the same digest returns the stored
// status and body; the same key with a different payload is a 409. Only
// successful (2xx) responses are recorded, so a failed attempt may be retried
// with the same key. Concurrent first attempts are serialized in-process and
// the record insert is a guarded (compare-and-set) store commit.
import { createHash } from "node:crypto";

import { ApiError } from "./errors.js";
import type { ServiceStore, StoreOp } from "./store.js";

/** JSON with object keys sorted at every level; rejects values JSON cannot represent exactly. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new TypeError("non-finite number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  throw new TypeError(`cannot canonicalize ${typeof v}`);
}

export function payloadDigest(v: unknown): string {
  return createHash("sha256").update(canonicalJson(v), "utf8").digest("hex");
}

export type IdemScope = { deploymentId: string; actor: string; operation: string; key: string };

export function scopeKey(s: IdemScope): string {
  return JSON.stringify([s.deploymentId, s.actor, s.operation, s.key]);
}

export type IdemResult = { status: number; body: unknown; replayed: boolean };

export class Idempotency {
  private inflight = new Set<string>();

  constructor(private store: ServiceStore, private nowIso: () => string) {}

  /** The stored response for (scope, payload), a 409 if the payload changed, or undefined. */
  async lookup(scope: IdemScope, payload: unknown): Promise<IdemResult | undefined> {
    const key = scopeKey(scope);
    const digest = payloadDigest(payload);
    const rec = await this.store.read((v) => v.idempotency(key));
    if (!rec) return undefined;
    if (rec.digest !== digest) {
      throw new ApiError("idempotency_payload_changed", "This Idempotency-Key was already used with a different request.");
    }
    return { status: rec.status, body: rec.body, replayed: true };
  }

  /**
   * Run `fn` once for (scope, payload). `fn` returns the response and any store
   * ops that must commit atomically with the idempotency record.
   */
  async run(
    scope: IdemScope,
    payload: unknown,
    fn: () => Promise<{ status: number; body: unknown; ops?: StoreOp[] }>,
  ): Promise<IdemResult> {
    const prior = await this.lookup(scope, payload);
    if (prior) return prior;
    const key = scopeKey(scope);
    if (this.inflight.has(key)) {
      throw new ApiError("contention", "A request with this Idempotency-Key is in progress.", { retryable: true });
    }
    this.inflight.add(key);
    try {
      const out = await fn();
      if (out.status < 200 || out.status > 299) return { ...out, replayed: false };
      const digest = payloadDigest(payload);
      const committed = await this.store.commit(
        [...(out.ops ?? []), { t: "idem", v: { scope: key, digest, status: out.status, body: out.body, createdAt: this.nowIso() } }],
        (v) => (v.idempotency(key) ? "exists" : true),
      );
      if (!committed.ok) {
        // Another writer recorded first: return its response, never ours.
        const again = await this.lookup(scope, payload);
        if (again) return again;
        throw new ApiError("contention", "Idempotency record conflict.");
      }
      return { status: out.status, body: out.body, replayed: false };
    } finally {
      this.inflight.delete(key);
    }
  }
}
