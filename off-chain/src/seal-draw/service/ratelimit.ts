// Token-bucket quotas. Pilot defaults (Operations, acceptance and delivery):
// 30 cached reads/minute/IP, 5 builds/minute/session, 2 live unsigned
// intents/session. A refusal carries Retry-After in whole seconds. These
// protect service resources; they are not the protocol's issuance limit.
import { ApiError } from "./errors.js";

export type BucketSpec = { capacity: number; perMs: number };

export const PILOT_LIMITS = {
  readsPerIp: { capacity: 30, perMs: 60_000 },
  buildsPerSession: { capacity: 5, perMs: 60_000 },
  /** Other mutations (wallet check, witness, jobs) per session. A service choice; the contract names no number. */
  writesPerSession: { capacity: 20, perMs: 60_000 },
  liveUnsignedPerSession: 2,
} as const;

export type Take = { ok: true } | { ok: false; retryAfterSeconds: number };

export class TokenBuckets {
  private buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private spec: BucketSpec, private maxKeys = 100_000) {}

  take(key: string, nowMs: number): Take {
    const rate = this.spec.capacity / this.spec.perMs; // tokens per ms
    const b = this.buckets.get(key) ?? { tokens: this.spec.capacity, at: nowMs };
    const elapsed = Math.max(0, nowMs - b.at);
    b.tokens = Math.min(this.spec.capacity, b.tokens + elapsed * rate);
    b.at = nowMs;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      this.set(key, b, nowMs);
      return { ok: true };
    }
    this.set(key, b, nowMs);
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - b.tokens) / rate / 1000)) };
  }

  private set(key: string, b: { tokens: number; at: number }, nowMs: number): void {
    this.buckets.delete(key);
    this.buckets.set(key, b);
    if (this.buckets.size > this.maxKeys) this.prune(nowMs);
  }

  /** Drop buckets that would be full again (indistinguishable from absent). */
  prune(nowMs: number): void {
    for (const [k, b] of this.buckets) {
      if (b.tokens + (nowMs - b.at) * (this.spec.capacity / this.spec.perMs) >= this.spec.capacity) this.buckets.delete(k);
    }
    // Still too many: evict oldest-touched (Map keeps insertion order).
    for (const k of this.buckets.keys()) {
      if (this.buckets.size <= this.maxKeys) break;
      this.buckets.delete(k);
    }
  }

  /** Throw a 429 when the bucket is empty. */
  enforce(key: string, nowMs: number, what: string): void {
    const t = this.take(key, nowMs);
    if (!t.ok) throw new ApiError("rate_limited", `Too many ${what}.`, { retryAfter: t.retryAfterSeconds });
  }
}

/**
 * The live-unsigned-intent cap. `liveExpiries` are the expiry times (ms) of
 * the session's live unsigned intents; Retry-After is until the earliest
 * of them lapses.
 */
export function enforceLiveIntentCap(liveExpiries: number[], nowMs: number, cap: number = PILOT_LIMITS.liveUnsignedPerSession): void {
  const live = liveExpiries.filter((e) => e > nowMs).sort((a, b) => a - b);
  if (live.length < cap) return;
  throw new ApiError("rate_limited", `At most ${cap} unsigned intents may be open at once. Sign or let one expire.`, {
    retryAfter: Math.max(1, Math.ceil((live[0]! - nowMs) / 1000)),
  });
}
