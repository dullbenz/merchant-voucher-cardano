// V1 worker recovery: a provider request with no HTTP response must not stop the worker.
// Offline: no provider, key or network.
import { describe, expect, it } from "vitest"
import { runInNewContext } from "node:vm"
import { transientProviderError } from "./connect.mjs"
import { READ_STAGES, backoffMs, retryingTick } from "./judge-worker.mjs"

// What MeshSDK's parseHttpError throws in Node when a request gets no response:
// it evaluates `error.request instanceof XMLHttpRequest` where no such global exists.
// The expression runs in a fresh V8 context (plain Node built-ins, no XMLHttpRequest)
// so the result does not depend on whatever another test or dependency put on
// this process's global, and this process's global is never read or written.
const noResponse = (): unknown => {
  try {
    runInNewContext("error.request instanceof XMLHttpRequest", { error: { request: {} } })
  } catch (e) {
    return e
  }
  throw new Error("a fresh context unexpectedly defines XMLHttpRequest")
}

describe("transient provider errors", () => {
  it("treats MeshSDK's missing-XMLHttpRequest ReferenceError as transient, without touching the global", () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest")
    const e = noResponse() as Error
    // The exact error, from another realm: so the check must not rely on instanceof alone.
    expect(e).not.toBeInstanceOf(ReferenceError)
    expect(e.name).toBe("ReferenceError")
    expect(e.message).toBe("XMLHttpRequest is not defined")
    expect(transientProviderError(e)).toBe(true)
    // The same error from this realm, and lookalikes that are not it.
    expect(transientProviderError(new ReferenceError("XMLHttpRequest is not defined"))).toBe(true)
    expect(transientProviderError(new ReferenceError("foo is not defined"))).toBe(false)
    expect(transientProviderError(new TypeError("XMLHttpRequest is not defined"))).toBe(false)
    expect(transientProviderError({ name: "ReferenceError" })).toBe(false)
    // This process's global is exactly as it was: same presence, value and attributes.
    expect(Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest")).toEqual(before)
  })
  it("retries network codes, 408/425/429 and 5xx only", () => {
    for (const code of ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ERR_NETWORK"])
      expect(transientProviderError(Object.assign(new Error("x"), { code }))).toBe(true)
    expect(transientProviderError(new Error("socket hang up"))).toBe(true)
    for (const status of [408, 425, 429, 500, 502, 503, 504])
      expect(transientProviderError({ status })).toBe(true)
    expect(transientProviderError(JSON.stringify({ status: 503, error: "x" }))).toBe(true)
    for (const status of [400, 403, 404, 418])
      expect(transientProviderError({ status })).toBe(false)
    expect(transientProviderError(new Error("unverified deployment"))).toBe(false)
    expect(transientProviderError(undefined)).toBe(false)
  })
})

describe("worker read-stage retry", () => {
  const transient = () => Object.assign(new Error("provider request got no HTTP response (get)"), { transient: true })

  it("backs off 2 s doubling to a 60 s ceiling", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map(backoffMs)).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000])
  })

  it("retries a transient failure at read_tip (the V1 crash) and every other read stage", async () => {
    for (const stage of READ_STAGES) {
      const context = { stage: "" }, retries: number[] = [], waits: number[] = []
      let calls = 0
      const tick = retryingTick(async () => {
        context.stage = stage
        calls++
        if (calls < 3) throw transient()
      }, { context, onRetry: (_e: unknown, n: number) => retries.push(n), delay: async (ms: number) => { waits.push(ms) } })
      await tick(); await tick(); await tick(); await tick()
      expect(calls).toBe(4)
      expect(retries).toEqual([0, 1])
      expect(waits).toEqual([2000, 4000])
    }
  })

  it("resets the backoff after a successful tick", async () => {
    const context = { stage: "read_tip" }, waits: number[] = []
    const plan = [true, false, true]
    const tick = retryingTick(async () => { if (plan.shift()) throw transient() },
      { context, onRetry: () => {}, delay: async (ms: number) => { waits.push(ms) } })
    await tick(); await tick(); await tick()
    expect(waits).toEqual([2000, 2000])
  })

  it("never retries in execute, even for a transient error", async () => {
    const context = { stage: "read_tip" }
    const tick = retryingTick(async () => { context.stage = "execute"; throw transient() },
      { context, onRetry: () => { throw new Error("must not retry") }, delay: async () => {} })
    await expect(tick()).rejects.toThrow(/no HTTP response/)
  })

  it("stops on a non-transient error in a read stage", async () => {
    const context = { stage: "read_tip" }
    const tick = retryingTick(async () => { throw new Error("chain identity") },
      { context, onRetry: () => { throw new Error("must not retry") }, delay: async () => {} })
    await expect(tick()).rejects.toThrow("chain identity")
    const stale = retryingTick(async () => { throw Object.assign(new Error("x"), { transient: "yes" }) },
      { context, onRetry: () => { throw new Error("must not retry") }, delay: async () => {} })
    await expect(stale()).rejects.toThrow("x")
  })
})
