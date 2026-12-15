import { describe, expect, it } from "vitest";

import { ApiError } from "./errors.js";
import * as schema from "./schema.js";

const H = "ab".repeat(32);
const REF = `${H}#0`;
const UNIT = "cd".repeat(28) + "0102";
const D = "d1".repeat(24);

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApiError) return `${e.status}:${e.code}`;
    throw e;
  }
  return "ok";
}

const intent = (action: string, params: unknown, extra: Record<string, unknown> = {}) => ({
  deploymentId: "dep-1",
  bindingId: "bind_1",
  action,
  params,
  expectedRefs: [REF],
  maxFeeLovelace: "2000000",
  ...extra,
});

describe("intent schema", () => {
  const valid: [string, Record<string, unknown>][] = [
    ["create", { presetId: "3", creatorSeedRef: REF, priceLovelace: "5000000", closeMs: "1800000000000" }],
    ["create", { presetId: "3", creatorSeedRef: REF, priceLovelace: "5000000", closeMs: "1800000000000", maxIssued: "100" }],
    ["order", { drawId: D, qty: 1 }],
    ["fill", { drawId: D, orderRef: REF }],
    ["cancel", { drawId: D, orderRef: REF }],
    ["contribute", { drawId: D, nonceHex32: "0f".repeat(32) }],
    ["claim", { drawId: D, receiptRef: REF, unit: UNIT }],
    ["refund", { drawId: D, receiptRef: REF, unit: UNIT }],
    ["close", { drawId: D, nodeRef: REF }],
    ["reclaim", { drawId: D, potRef: REF }],
    ["burnLosing", { drawId: D, receiptRef: REF, unit: UNIT }],
  ];

  it.each(valid)("accepts a well-formed %s", (action, params) => {
    const b = schema.intent(intent(action, params));
    expect(b.action).toBe(action);
    expect(b.params).toEqual(params);
  });

  it.each(valid)("rejects an unknown field in %s params", (action, params) => {
    expect(code(() => schema.intent(intent(action, { ...params, amount: "1" })))).toBe("400:unknown_field");
  });

  it.each(valid)("rejects a missing field in %s params", (action, params) => {
    const [first] = Object.keys(params);
    const p = { ...params };
    delete p[first!];
    expect(code(() => schema.intent(intent(action, p)))).toBe("400:malformed");
  });

  it("checks the encoding of a creator's terms", () => {
    const base = { presetId: "3", creatorSeedRef: REF, priceLovelace: "5000000", closeMs: "1800000000000" };
    const bad: Record<string, unknown>[] = [
      { priceLovelace: "0" },
      { priceLovelace: "05" },
      { priceLovelace: 5000000 },
      { priceLovelace: "-1" },
      { closeMs: "1800000000001" },
      { closeMs: 1800000000000 },
      { closeMs: "0" },
      { closeMs: "18000000000000000" },
      { maxIssued: "0" },
      { maxIssued: "16777217" },
      { maxIssued: 10 },
    ];
    for (const over of bad) expect(code(() => schema.intent(intent("create", { ...base, ...over }))), JSON.stringify(over)).toBe("400:malformed");
    expect(code(() => schema.intent(intent("create", { ...base, maxIssued: "16777216" })))).toBe("ok");
  });

  it("rejects unknown top-level fields and actions outside the union", () => {
    expect(code(() => schema.intent(intent("order", { drawId: D, qty: 1 }, { payTo: "addr" })))).toBe("400:unknown_field");
    expect(code(() => schema.intent(intent("merge", { drawId: D })))).toBe("400:malformed");
    expect(code(() => schema.intent(intent("sweep", { drawId: D })))).toBe("400:malformed");
  });

  it("requires qty exactly 1", () => {
    for (const qty of [0, 2, "1", 1.0000001, true]) {
      expect(code(() => schema.intent(intent("order", { drawId: D, qty })))).toBe("400:malformed");
    }
  });

  it("requires nonceHex32 to be exactly 64 lowercase hex", () => {
    for (const n of ["0f".repeat(31) + "0", "0f".repeat(32) + "0", "0F".repeat(32), "0f".repeat(16), "zz".repeat(32)]) {
      expect(code(() => schema.intent(intent("contribute", { drawId: D, nonceHex32: n })))).toBe("400:malformed");
    }
  });

  it("enforces ref format", () => {
    for (const r of [H, `${H}#`, `${H}#01`, `${H}#-1`, `${H.toUpperCase()}#0`, `${H.slice(2)}#0`, `${H}#0#1`, `${H}#1.5`]) {
      expect(code(() => schema.intent(intent("fill", { drawId: D, orderRef: r })))).toBe("400:malformed");
    }
    expect(code(() => schema.intent(intent("fill", { drawId: D, orderRef: `${H}#12` })))).toBe("ok");
  });

  it("requires decimal-string lovelace and unique refs", () => {
    for (const fee of [2000000, "-1", "01", "1.5", "1e6", "", " 1"]) {
      expect(code(() => schema.intent(intent("order", { drawId: D, qty: 1 }, { maxFeeLovelace: fee })))).toBe("400:malformed");
    }
    expect(code(() => schema.intent(intent("order", { drawId: D, qty: 1 }, { expectedRefs: [REF, REF] })))).toBe("400:malformed");
  });

  it("validates the asset unit as policy + name hex", () => {
    for (const u of ["cd".repeat(27), "CD".repeat(28), "cd".repeat(28) + "0", "cd".repeat(28) + "00".repeat(33)]) {
      expect(code(() => schema.intent(intent("claim", { drawId: D, receiptRef: REF, unit: u })))).toBe("400:malformed");
    }
  });
});

describe("other bodies", () => {
  const wc = {
    networkId: 0,
    changeHex: "00ab",
    receiveHex: "00cd",
    utxos: [{ ref: REF, addressHex: "00ab", valueDigest: H }],
    collateralRefs: [],
  };

  it("wallet/check: strict, bounded page", () => {
    expect(code(() => schema.walletCheck(wc))).toBe("ok");
    expect(code(() => schema.walletCheck({ ...wc, magic: 1, cursor: "c1" }))).toBe("ok");
    expect(code(() => schema.walletCheck({ ...wc, stake: "x" }))).toBe("400:unknown_field");
    expect(code(() => schema.walletCheck({ ...wc, utxos: [{ ...wc.utxos[0], lovelace: "1" }] }))).toBe("400:unknown_field");
    expect(code(() => schema.walletCheck({ ...wc, changeHex: "00AB" }))).toBe("400:malformed");
    expect(code(() => schema.walletCheck({ ...wc, networkId: "0" }))).toBe("400:malformed");
    const many = Array.from({ length: 51 }, (_, i) => ({ ref: `${H}#${i}`, addressHex: "00", valueDigest: H }));
    expect(code(() => schema.walletCheck({ ...wc, utxos: many }))).toBe("400:malformed");
    expect(schema.walletCheck({ ...wc, finalPage: true }).finalPage).toBe(true);
    expect(schema.walletCheck(wc).finalPage).toBeUndefined();
    expect(code(() => schema.walletCheck({ ...wc, finalPage: "yes" }))).toBe("400:malformed");
  });

  it("draw IDs are 24-byte hashes (48 lowercase hex)", () => {
    for (const d of ["d1", D.toUpperCase(), D + "00", D.slice(2)]) {
      expect(code(() => schema.intent(intent("order", { drawId: d, qty: 1 })))).toBe("400:malformed");
    }
    expect(code(() => schema.pathDrawId("d1"))).toBe("404:not_found");
    expect(schema.pathDrawId(D)).toBe(D);
  });

  it("positions, witness and jobs are strict", () => {
    expect(code(() => schema.positions({ bindingId: "b1" }))).toBe("ok");
    expect(code(() => schema.positions({ bindingId: "b1", address: "x" }))).toBe("400:unknown_field");
    expect(code(() => schema.witness({ bodyHash: H, witnessSetCbor: "a100" }))).toBe("ok");
    expect(code(() => schema.witness({ bodyHash: H, witnessSetCbor: "a100", txCbor: "84" }))).toBe("400:unknown_field");
    expect(code(() => schema.witness({ bodyHash: H, witnessSetCbor: "A100" }))).toBe("400:malformed");
    expect(code(() => schema.witness({ bodyHash: H, witnessSetCbor: "" }))).toBe("400:malformed");
    expect(code(() => schema.job({ deploymentId: "d", drawId: D, task: "advance", expectedRef: REF }))).toBe("ok");
    expect(code(() => schema.job({ deploymentId: "d", drawId: D, task: "spend", expectedRef: REF }))).toBe("400:malformed");
    expect(code(() => schema.job({ deploymentId: "d", drawId: D, task: "advance", expectedRef: REF, amount: "5" }))).toBe("400:unknown_field");
  });

  it("Idempotency-Key must be a lowercase UUID", () => {
    expect(schema.idempotencyKey("3b241101-e2bb-4255-8caf-4136c566a962")).toBe("3b241101-e2bb-4255-8caf-4136c566a962");
    for (const k of [undefined, "", "not-a-uuid", "3B241101-E2BB-4255-8CAF-4136C566A962", ["3b241101-e2bb-4255-8caf-4136c566a962"]]) {
      expect(code(() => schema.idempotencyKey(k as never))).toBe("400:malformed");
    }
  });

  it("enforces the 64 KiB body limit and JSON syntax", () => {
    expect(code(() => schema.parseJson(Buffer.alloc(64 * 1024 + 1, 0x20)))).toBe("413:body_too_large");
    expect(code(() => schema.parseJson(Buffer.from("{")))).toBe("400:malformed");
    expect(schema.parseJson(Buffer.from('{"a":1}'))).toEqual({ a: 1 });
  });

  it("draws query: limit ≤ 25 and no unknown parameters", () => {
    expect(schema.drawsQuery(new URLSearchParams("phase=sale&limit=25"))).toEqual({ phase: "sale", limit: 25 });
    expect(code(() => schema.drawsQuery(new URLSearchParams("limit=26")))).toBe("400:malformed");
    expect(code(() => schema.drawsQuery(new URLSearchParams("limit=0")))).toBe("400:malformed");
    expect(code(() => schema.drawsQuery(new URLSearchParams("phase=winning")))).toBe("400:malformed");
    for (const p of ["sale", "seal", "verifying", "settled", "claimable", "claimed", "refund", "closed"]) {
      expect(schema.drawsQuery(new URLSearchParams(`phase=${p}`)).phase).toBe(p);
    }
    expect(code(() => schema.drawsQuery(new URLSearchParams("phase=contribution")))).toBe("400:malformed");
    expect(code(() => schema.drawsQuery(new URLSearchParams("owner=me")))).toBe("400:unknown_field");
  });
});
