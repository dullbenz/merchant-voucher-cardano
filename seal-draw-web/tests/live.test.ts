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
