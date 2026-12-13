import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmedKey, pendingOrders } from "../src/live";

const order = (ref: string, actions: string[]) => ({ ref, actions }) as never;

test("pending orders count only fillable orders, never issued tickets", () => {
  assert.equal(pendingOrders({ orders: undefined }), 0);
  assert.equal(pendingOrders({ orders: [] }), 0);
  assert.equal(
    pendingOrders({ orders: [order("a#0", ["fill", "cancel"]), order("b#0", ["cancel"]), order("c#1", ["fill"])] }),
    2,
  );
});

test("confirmed key changes only when a transaction newly confirms", () => {
  const ok = (t: { status: string }) => t.status === "confirmed";
  const before = [
    { txHash: "b", status: "confirmed" },
    { txHash: "a", status: "submitted" },
  ];
  const same = [
    { txHash: "a", status: "submitted" },
    { txHash: "b", status: "confirmed" },
  ];
  const after = [
    { txHash: "a", status: "confirmed" },
    { txHash: "b", status: "confirmed" },
  ];
  assert.equal(confirmedKey(before, ok), confirmedKey(same, ok));
  assert.notEqual(confirmedKey(before, ok), confirmedKey(after, ok));
  assert.equal(confirmedKey([], ok), "");
});

test("next boundary is the earliest phase time still ahead", async () => {
  const { nextBoundary } = await import("../src/live");
  const at = (s: number) => new Date(s * 1000).toISOString();
  const draws = [
    { closeTime: at(100), sealEndTime: at(200), refundTime: at(900) },
    { closeTime: at(50), sealEndTime: at(150), refundTime: at(800) },
  ];
  assert.equal(nextBoundary(draws, 0), 50_000);
  assert.equal(nextBoundary(draws, 50_000), 100_000);
  assert.equal(nextBoundary(draws, 150_000), 200_000);
  assert.equal(nextBoundary(draws, 900_000), null);
  assert.equal(nextBoundary([{ closeTime: "", sealEndTime: "x", refundTime: "" }], 0), null);
  assert.equal(nextBoundary([], 0), null);
});
