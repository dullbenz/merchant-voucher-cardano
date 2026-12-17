import { describe, expect, it } from "vitest"
import { existingRegistration } from "./verify.mjs"

const REWARD = "stake_test17pvffwl2fhxrrpthq2a0mmzqnfctun752pwtjl5cr0333tsmrxyk2"
const TX = "41".repeat(32)
const tip = { slot: 2000, height: 110 }

function provider(over: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = {
    ["accounts/" + REWARD]: { registered: true },
    [`accounts/${REWARD}/registrations`]: [{ tx_hash: TX, action: "registered" }],
    ["txs/" + TX]: { block: "b1".repeat(32), block_height: 100, slot: 900, valid_contract: true },
    [`txs/${TX}/stakes`]: [{ address: REWARD, registration: true }],
    ...over,
  }
  return {
    async get(path: string) {
      if (!(path in data) || data[path] === undefined) throw Object.assign(Error("404 not found"), { status: 404 })
      return data[path]
    },
  }
}

describe("existing verifier registration", () => {
  it("accepts the credential's single registration at depth 3 or more", async () => {
    const r = await existingRegistration(provider(), tip, REWARD)
    expect(r).toMatchObject({ status: "confirmed", existing: true, txHash: TX, height: 100, slot: "900", depth: 11 })
  })
  it("is absent when the credential is not registered", async () => {
    expect(await existingRegistration(provider({ ["accounts/" + REWARD]: { registered: false } }), tip, REWARD)).toBeNull()
    expect(await existingRegistration(provider({ ["accounts/" + REWARD]: undefined }), tip, REWARD)).toBeNull()
  })
  it("refuses any history other than one registration, and a transaction that is not exactly it", async () => {
    const twice = [{ tx_hash: TX, action: "registered" }, { tx_hash: "42".repeat(32), action: "deregistered" }]
    expect((await existingRegistration(provider({ [`accounts/${REWARD}/registrations`]: twice }), tip, REWARD))?.status).toBe("mismatch")
    expect((await existingRegistration(provider({ [`txs/${TX}/stakes`]: [{ address: "stake_test1other", registration: true }] }), tip, REWARD))?.status).toBe("mismatch")
    expect((await existingRegistration(provider({ ["txs/" + TX]: { block: "b1".repeat(32), block_height: 100, slot: 900, valid_contract: false } }), tip, REWARD))?.status).toBe("mismatch")
  })
  it("is not confirmed below depth 3", async () => {
    expect((await existingRegistration(provider(), { slot: 2000, height: 101 }, REWARD))?.status).toBe("included")
  })
})
