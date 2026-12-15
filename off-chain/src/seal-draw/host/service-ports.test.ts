import { describe, expect, it } from "vitest"
import { HEALTH_PORT, INGRESS_PORT, portsOf } from "./service.mjs"

describe("service ports", () => {
  it("defaults to the production ports", () => {
    expect(portsOf({})).toEqual({ ingress: INGRESS_PORT, health: HEALTH_PORT })
    expect(portsOf({ SD_INGRESS_PORT: "", SD_HEALTH_PORT: "" })).toEqual({ ingress: 18793, health: 18794 })
  })
  it("accepts distinct staging ports", () => {
    expect(portsOf({ SD_INGRESS_PORT: "18795", SD_HEALTH_PORT: "18796" })).toEqual({ ingress: 18795, health: 18796 })
  })
  it("refuses bad or clashing ports", () => {
    for (const env of [{ SD_INGRESS_PORT: "80" }, { SD_INGRESS_PORT: "70000" }, { SD_HEALTH_PORT: "18x95" }, { SD_INGRESS_PORT: "18794" }])
      expect(() => portsOf(env)).toThrow()
  })
})
