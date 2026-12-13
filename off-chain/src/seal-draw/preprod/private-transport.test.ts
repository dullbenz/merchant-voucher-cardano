import { describe, expect, it } from "vitest"
import { permitted, transportConfig, participantOrigin } from "./private-transport.mjs"

const origin = participantOrigin
const req = (path: string, method = "GET", headers: Record<string, string> = {}) => ({
  url: "/api/v1/" + path,
  method,
  headers: {
    origin,
    "sec-fetch-site": "same-origin",
    ...(method === "POST"
      ? {
          "content-type": "application/json",
          "x-csrf-token": "csrf",
          "content-length": "2",
          "idempotency-key": "test",
        }
      : {}),
    ...headers,
  },
})
const witness = "intents/00000000-0000-4000-8000-000000000000/witness"

describe("private participant boundary", () => {
  it("keeps setup and tracking available with both ends in disabled mode", () => {
    for (const path of [
      "context",
      "draws",
      "draws?cursor=abc",
      "draws/" + "a".repeat(48),
      "tx/" + "b".repeat(64),
    ])
      expect(permitted(req(path), origin, "disabled")).toBe(true)
    for (const path of ["wallet/check", "wallet/positions"])
      expect(permitted(req(path, "POST"), origin, "disabled")).toBe(true)
    for (const path of ["intents", witness]) {
      expect(permitted(req(path, "POST"), origin, "disabled")).toBe(false)
      expect(permitted(req(path, "POST"), origin, "open")).toBe(true)
      expect(permitted(req(path, "POST", { "idempotency-key": "" }), origin, "open")).toBe(false)
    }
  })

  it("never offers a job, worker, arbitrary submit or server signer route", () => {
    for (const path of [
      "jobs",
      "jobs/one",
      "worker",
      "sign",
      "submit",
      "tx/submit",
      "intents/x/witness",
      "intents?mode=open",
      "wallet/check?extra=1",
      "context?next=x",
    ]) {
      for (const method of ["GET", "POST", "PUT", "OPTIONS"])
        expect(permitted(req(path, method), origin, "open")).toBe(false)
    }
  })

  it("rejects a foreign or missing origin, malformed lengths, wrong type and absent CSRF", () => {
    for (const headers of [
      { origin: "https://sealdraw.vercel.app" },
      { origin: "" },
      { "sec-fetch-site": "cross-site" },
      { "content-type": "text/plain" },
      { "content-length": "65537" },
      { "content-length": "-1" },
      { "transfer-encoding": "chunked" },
      { "x-csrf-token": "" },
    ])
      expect(permitted(req(witness, "POST", headers), origin, "open")).toBe(false)
    expect(permitted(req("context", "GET", { "content-length": "1" }), origin, "open")).toBe(false)
    expect(permitted(req("context", "GET", { origin: "https://sealdraw.vercel.app" }), origin, "open")).toBe(
      false,
    )
  })

  it("requires an unexpired bounded pairing and an exact supported mode", () => {
    const base = { VITE_SEALDRAW_MANIFEST_SHA256: "1".repeat(64) }
    for (const n of [0, 10, 10 + 4 * 60 * 60_000 + 1])
      expect(() => transportConfig({ ...base, SD_PAIR_UNTIL_MS: String(n) }, "disabled", 10)).toThrow(
        /configuration refused/,
      )
    expect(() => transportConfig({ ...base, SD_PAIR_UNTIL_MS: "1000" }, "unknown", 10)).toThrow(
      /configuration refused/,
    )
  })
})
