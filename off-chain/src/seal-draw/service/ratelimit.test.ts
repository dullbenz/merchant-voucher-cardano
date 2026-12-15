import { describe, expect, it } from "vitest";

import { ApiError } from "./errors.js";
import { enforceLiveIntentCap, DEFAULT_LIMITS, TokenBuckets } from "./ratelimit.js";

describe("token buckets", () => {
  it("30 reads per minute per IP, then Retry-After", () => {
    const b = new TokenBuckets(DEFAULT_LIMITS.readsPerIp);
    for (let i = 0; i < 30; i++) expect(b.take("1.2.3.4", 0).ok).toBe(true);
    const r = b.take("1.2.3.4", 0);
    expect(r).toEqual({ ok: false, retryAfterSeconds: 2 });
    expect(b.take("5.6.7.8", 0).ok).toBe(true); // per key
    expect(b.take("1.2.3.4", 2000).ok).toBe(true); // refilled one token
  });

  it("5 builds per minute per session", () => {
    const b = new TokenBuckets(DEFAULT_LIMITS.buildsPerSession);
    for (let i = 0; i < 5; i++) b.enforce("s", 0, "builds");
    const err = (() => {
      try {
        b.enforce("s", 0, "builds");
      } catch (e) {
        return e as ApiError;
      }
    })();
    expect(err?.status).toBe(429);
    expect(err?.headers()).toEqual({ "Retry-After": "12" });
  });

  it("prunes refilled buckets", () => {
    const b = new TokenBuckets({ capacity: 1, perMs: 1000 }, 2);
    b.take("a", 0);
    b.take("b", 0);
    b.take("c", 5000);
    expect(b.take("c", 5000).ok).toBe(false);
  });
});

describe("live unsigned intent cap", () => {
  it("allows 2 live intents, then 429 until the earliest expires", () => {
    expect(() => enforceLiveIntentCap([10_000], 0)).not.toThrow();
    expect(() => enforceLiveIntentCap([10_000, 5_000, -1], 0)).toThrowError(ApiError);
    try {
      enforceLiveIntentCap([10_000, 5_500], 0);
    } catch (e) {
      expect((e as ApiError).headers()).toEqual({ "Retry-After": "6" });
    }
    expect(() => enforceLiveIntentCap([10_000, 5_000], 5_000)).not.toThrow(); // one lapsed
  });
});
