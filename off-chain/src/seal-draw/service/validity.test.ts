import { describe, expect, it } from "vitest";

import { admissibleActions, quoteWindow, type DrawFacts } from "./validity.js";

const C = 10_000n;
const M = C + 180n;
const R = C + 7200n;

const draw = (o: Partial<DrawFacts> = {}): DrawFacts => ({
  closeSlot: C.toString(),
  sealEnd: M.toString(),
  refundAt: R.toString(),
  soldOut: false,
  merged: false,
  settled: false,
  swept: false,
  claimed: false,
  closed: false,
  outstandingReceipts: 1,
  ...o,
});

const w = (action: Parameters<typeof quoteWindow>[0], tip: bigint, d: DrawFacts | null = draw(), f = null as null | { endSlot: string }) =>
  quoteWindow(action, tip.toString(), d, f);

describe("sale phase (order/fill end by C)", () => {
  it("full 180-slot window well before C", () => {
    expect(w("order", 1000n)).toEqual({ ok: true, lowerSlot: "1000", upperSlotExclusive: "1180" });
  });
  it("clips to C and needs ≥ 60 s headroom", () => {
    expect(w("order", C - 100n)).toEqual({ ok: true, lowerSlot: (C - 100n).toString(), upperSlotExclusive: C.toString() });
    expect(w("order", C - 60n)).toEqual({ ok: true, lowerSlot: (C - 60n).toString(), upperSlotExclusive: C.toString() });
    const r = w("order", C - 59n);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/59 s left/);
    expect(w("order", C).ok).toBe(false);
  });
  it("fill needs a live order; sold out refuses", () => {
    expect(w("fill", 1000n, draw({ orderLive: true })).ok).toBe(true);
    expect(w("fill", 1000n, draw({ orderLive: false }))).toMatchObject({ ok: false, code: "contention" });
    expect(w("order", 1000n, draw({ soldOut: true })).ok).toBe(false);
  });
});

describe("contribution [C, M)", () => {
  it("opens exactly at C", () => {
    expect(w("contribute", C - 1n).ok).toBe(false);
    expect(w("contribute", C)).toEqual({ ok: true, lowerSlot: C.toString(), upperSlotExclusive: M.toString() });
  });
  it("closes with < 60 s before M and at M", () => {
    expect(w("contribute", M - 60n)).toEqual({ ok: true, lowerSlot: (M - 60n).toString(), upperSlotExclusive: M.toString() });
    expect(w("contribute", M - 59n).ok).toBe(false);
    expect(w("contribute", M).ok).toBe(false);
    expect(w("contribute", C, draw({ merged: true })).ok).toBe(false);
  });
});

describe("verification [M, R) and timeout from R", () => {
  it("merge at M, not before", () => {
    expect(w("merge", M - 1n).ok).toBe(false);
    expect(w("merge", M).ok).toBe(true);
  });
  it("begin/progress/settle need merged and end at R", () => {
    expect(w("settle", M, draw()).ok).toBe(false);
    expect(w("settle", R - 60n, draw({ merged: true }))).toEqual({ ok: true, lowerSlot: (R - 60n).toString(), upperSlotExclusive: R.toString() });
    expect(w("settle", R - 59n, draw({ merged: true })).ok).toBe(false);
    expect(w("progress", R, draw({ merged: true })).ok).toBe(false);
  });
  it("refund/close start exactly at R on an unsettled pot", () => {
    expect(w("refund", R - 1n).ok).toBe(false);
    expect(w("refund", R)).toEqual({ ok: true, lowerSlot: R.toString(), upperSlotExclusive: (R + 180n).toString() });
    expect(w("refund", R, draw({ settled: true })).ok).toBe(false);
    expect(w("close", R, draw({ outstandingReceipts: 1 })).ok).toBe(false);
    expect(w("close", R, draw({ outstandingReceipts: 0 })).ok).toBe(true);
  });
});

describe("successful path and cleanup", () => {
  it("claim needs a settled draw (shards are swept after it); no time limit, finite TTL", () => {
    expect(w("claim", R + 99_999n, draw({})).ok).toBe(false);
    expect(w("claim", R + 99_999n, draw({ settled: true }))).toEqual({
      ok: true,
      lowerSlot: (R + 99_999n).toString(),
      upperSlotExclusive: (R + 99_999n + 180n).toString(),
    });
    expect(w("claim", R, draw({ settled: true, claimed: true })).ok).toBe(false);
    expect(w("sweep", R, draw({ settled: true })).ok).toBe(false);
    expect(w("sweep", R, draw({ settled: true, claimed: true })).ok).toBe(true);
  });
  it("cancel needs only a live order, before or after close", () => {
    expect(w("cancel", 5n, draw({ orderLive: true })).ok).toBe(true);
    expect(w("cancel", R + 5n, draw({ orderLive: true, closed: true })).ok).toBe(true);
    expect(w("cancel", 5n, draw({ orderLive: false })).ok).toBe(false);
  });
  it("reclaim after claim or close", () => {
    expect(w("reclaim", R, draw({ settled: true, swept: true })).ok).toBe(false);
    expect(w("reclaim", R, draw({ claimed: true })).ok).toBe(true);
    expect(w("reclaim", R, draw({ closed: true })).ok).toBe(true);
  });
  it("losing receipts retire only after the claim", () => {
    expect(w("burnLosing", R, draw({ settled: true, swept: true })).ok).toBe(false);
    expect(w("burnLosing", R, draw({ settled: true, swept: true, claimed: true })).ok).toBe(true);
    expect(w("burnLosing", R, draw({ claimed: true })).ok).toBe(false);
  });
});

describe("create (minimum sale length)", () => {
  it("clips to the last slot that leaves the minimum sale length and refuses past it", () => {
    expect(w("create", 100n, null, { endSlot: "200" })).toEqual({ ok: true, lowerSlot: "100", upperSlotExclusive: "200" });
    expect(w("create", 100n, null, { endSlot: "9999" })).toEqual({ ok: true, lowerSlot: "100", upperSlotExclusive: "280" });
    expect(w("create", 141n, null, { endSlot: "200" }).ok).toBe(false);
    expect(w("create", 200n, null, { endSlot: "200" }).ok).toBe(false);
    expect(w("create", 100n, null, null).ok).toBe(false);
  });
});

describe("admissibleActions", () => {
  it("lists what the tip allows", () => {
    const all = ["order", "contribute", "claim", "refund", "close", "reclaim", "burnLosing"] as const;
    expect(admissibleActions("100", draw(), all)).toEqual(["order"]);
    expect(admissibleActions(C.toString(), draw(), all)).toEqual(["contribute"]);
    expect(admissibleActions(R.toString(), draw(), all)).toEqual(["refund"]);
  });
});
