import { describe, expect, it } from "vitest";

import { ApiError, ERROR_STATUS, toApiError } from "./errors.js";

describe("error envelope", () => {
  it("maps codes to the contract's statuses", () => {
    const byStatus = new Map<number, string[]>();
    for (const [code, s] of Object.entries(ERROR_STATUS)) byStatus.set(s, [...(byStatus.get(s) ?? []), code]);
    expect([...byStatus.keys()].sort((a, b) => a - b)).toEqual([400, 403, 404, 409, 410, 412, 413, 422, 429, 503]);
    expect(ERROR_STATUS.origin_mismatch).toBe(403);
    expect(ERROR_STATUS.csrf_mismatch).toBe(403);
    expect(ERROR_STATUS.witness_mismatch).toBe(403);
    expect(ERROR_STATUS.idempotency_payload_changed).toBe(409);
    expect(ERROR_STATUS.wrong_phase).toBe(409);
    expect(ERROR_STATUS.quote_expired).toBe(410);
    expect(ERROR_STATUS.binding_stale).toBe(412);
    expect(ERROR_STATUS.release_digest_changed).toBe(412);
    expect(ERROR_STATUS.body_too_large).toBe(413);
    expect(ERROR_STATUS.fee_cap_exceeded).toBe(422);
    expect(ERROR_STATUS.chain_untrusted).toBe(503);
  });

  it("builds the exact envelope fields", () => {
    const e = new ApiError("contention", "changed", { latestRef: `${"ab".repeat(32)}#0`, txHash: "cd".repeat(32) });
    expect(e.envelope("req-1")).toEqual({
      code: "contention",
      message: "changed",
      requestId: "req-1",
      retryable: true,
      recovery: expect.any(String),
      latestRef: `${"ab".repeat(32)}#0`,
      txHash: "cd".repeat(32),
    });
    expect(Object.keys(new ApiError("malformed", "x").envelope("r"))).toEqual(["code", "message", "requestId", "retryable", "recovery"]);
  });

  it("429 always carries Retry-After in whole seconds", () => {
    expect(() => new ApiError("rate_limited", "x")).toThrow();
    const e = new ApiError("rate_limited", "x", { retryAfter: 1.2 });
    expect(e.status).toBe(429);
    expect(e.headers()).toEqual({ "Retry-After": "2" });
  });

  it("turns unknown failures into a generic retryable 503", () => {
    const e = toApiError(new Error("https://secret-provider/key=abc failed"));
    expect(e.status).toBe(503);
    expect(e.retryable).toBe(true);
    expect(e.message).not.toContain("secret");
  });
});
