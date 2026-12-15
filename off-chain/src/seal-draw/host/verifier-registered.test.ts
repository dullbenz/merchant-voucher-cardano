import { describe, expect, it } from "vitest"
import { verifierRegistered } from "./runtime.mjs"

describe("verifier registration", () => {
  it("uses registered, not active (registered but never delegated)", () => {
    expect(verifierRegistered({ active: false, registered: true })).toBe(true)
    expect(verifierRegistered({ active: true, registered: false })).toBe(false)
    expect(verifierRegistered({ active: false, registered: false })).toBe(false)
  })
  it("falls back to active only without a registered field", () => {
    expect(verifierRegistered({ active: true })).toBe(true)
    expect(verifierRegistered({ active: false })).toBe(false)
    expect(verifierRegistered(null)).toBe(false)
    expect(verifierRegistered({ registered: "true" })).toBe(false)
  })
})
