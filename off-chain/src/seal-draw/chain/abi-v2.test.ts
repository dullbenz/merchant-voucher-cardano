import { describe, expect, it } from "vitest";
import { PRESET, receiptName, receiptIndex, drawIdOf } from "./abi.mjs";
import { MAX_TICKETS, PRESET_V2, capacityOf, factoryStateV2, presetTermsV2 } from "./abi-v2.mjs";

const creator = { key: "c1".repeat(28) };
const drawId = drawIdOf({ txHash: "11".repeat(32), outputIndex: 0 });

describe("SealDraw V2 ABI", () => {
  it("keeps the pilot's price, deposits, VDF iterations and schedule", () => {
    for (const k of ["price", "receiptAda", "seed", "potDeposit", "nodeDeposit", "verifyDeposit", "iterations", "saleMs", "sealMs", "timeoutMs"] as const)
      expect(PRESET_V2[k]).toBe(PRESET[k]);
    expect(PRESET_V2.id).toBe(2);
  });

  it("defaults to no creator cap: the receipt encoding bound 2^24", () => {
    expect(MAX_TICKETS).toBe(16_777_216n);
    expect(presetTermsV2(drawId, creator, 1_000n).maxIssued).toBe(MAX_TICKETS);
    expect(capacityOf("")).toBe(MAX_TICKETS);
  });

  it("accepts a creator cap in [1, 2^24] and nothing else", () => {
    for (const ok of ["1", "9", "12", "16777216"]) expect(capacityOf(ok)).toBe(BigInt(ok));
    for (const bad of ["0", "-1", "16777217", "1.5", "01", "1e3", "abc", "999999999"])
      expect(() => capacityOf(bad)).toThrow();
  });

  it("encodes the last zero-based index and refuses the next", () => {
    const last = Number(MAX_TICKETS) - 1;
    expect(receiptIndex(drawId, receiptName(drawId, last))).toBe(last);
    for (const i of [8, 255, 256, 65_535, 65_536]) expect(receiptIndex(drawId, receiptName(drawId, i))).toBe(i);
    expect(() => receiptName(drawId, Number(MAX_TICKETS))).toThrow();
  });

  it("factory datum has no counter and no deadline", () => {
    expect(factoryStateV2({ drawPolicy: "ab".repeat(28) })).toEqual({ alternative: 0, fields: ["ab".repeat(28), 2n] });
    expect(() => factoryStateV2({ drawPolicy: "ab" })).toThrow();
  });

  it("follows the creator's close time", () => {
    const t = presetTermsV2(drawId, creator, 1_000n, "9");
    expect([t.close, t.sealEnd, t.refundAt]).toEqual([1_000n, 1_000n + PRESET.sealMs, 1_000n + PRESET.timeoutMs]);
  });
});
