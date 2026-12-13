import { afterEach, describe, expect, it, vi } from "vitest"
import { formatWorkerError, logWorkerError } from "./worker-log.mjs"

afterEach(() => vi.restoreAllMocks())

describe("worker journal errors", () => {
  it("retains the original cause, stack, status and code without leaking credentials", () => {
    const key = "provider-abc-123456"
    const inner = Object.assign(new Error("HTTP 503 from https://" + key + ".example/status"), {
      code:"ERR_BAD_RESPONSE", status:503, config:{ untouchedSecret:"hidden-request-object" },
    })
    const outer = new Error("Preprod evaluation unavailable or refused", { cause:inner })
    const detail = formatWorkerError(outer, [key])
    expect(detail).toMatchObject({ message:outer.message, cause:{ code:"ERR_BAD_RESPONSE", status:503, message:"HTTP 503 from [redacted URL]" } })
    expect(detail.cause.stack).toContain("worker-log.test.ts")
    expect(JSON.stringify(detail)).not.toContain(key)
    expect(JSON.stringify(detail)).not.toContain("hidden-request-object")
  })
  it("logs useful stage and original error even before credentials are available", () => {
    const output = vi.spyOn(console, "error").mockImplementation(() => {})
    logWorkerError("worker_stopped", { stage:"reconcile", hash:"a".repeat(64) }, new Error("unexpected chain time"), {})
    expect(JSON.parse(output.mock.calls[0][0])).toMatchObject({ event:"worker_stopped", stage:"reconcile", hash:"a".repeat(64), error:{message:"unexpected chain time"} })
  })
  it("redacts authorization and raw transaction bytes and handles circular causes", () => {
    const e = new Error("authorization: Bearer sensitiveValue " + "f".repeat(256))
    e.cause = e
    const detail = formatWorkerError(e)
    expect(detail.message).toBe("authorization: [redacted] [redacted transaction bytes]")
    expect(detail.cause.message).toBe("[nested error omitted]")
  })
})
