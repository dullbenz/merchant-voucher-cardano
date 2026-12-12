import { pubKeyAddress, serializeAddressObj, serializeData, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { type DrawTerms, orderDatum, potDatum, shardDatum, shardName } from "./encoding.js";
import { checkTerms, classify, LIMITS } from "./escrow.js";
import { DEFAULT_PARAMS } from "./settings.js";

// Unit tests of what the builders decide before building: the role of a UTxO
// at the script address (as the validator derives it) and the CreateDraw
// pre-checks. The builders themselves run against the node in
// src/escrow.e2e.test.ts.

const policy = "ab".repeat(28);
const creator = serializeAddressObj(pubKeyAddress("11".repeat(28), "22".repeat(28)), 0);
const terms: DrawTerms = {
  drawId: "cd".repeat(24),
  creator,
  k: 2,
  ticketPrice: 5_000_000n,
  closeTime: 1_800_000_000_000,
  seed: 0n,
  potDeposit: LIMITS.minPotDeposit,
  shardDeposit: LIMITS.minShardDeposit,
};
const cbor = (j: unknown) => serializeData(j as never, "JSON");
const utxo = (datum: unknown, assets: [string, string][]): UTxO => ({
  input: { txHash: "00".repeat(32), outputIndex: 0 },
  output: {
    address: "addr_test1wz",
    amount: [{ unit: "lovelace", quantity: "5000000" }, ...assets.map(([unit, quantity]) => ({ unit, quantity }))],
    plutusData: cbor(datum),
  },
});

describe("classify: a role needs the asset and the datum together", () => {
  const shard = { index: 1, sold: 0, refunded: 0, acc: "00".repeat(32) };
  const order = { qty: 1, maxFillerFee: 0n, receiptLovelace: 1_700_000n, owner: creator, recipient: creator };

  it("pot, shard and order", () => {
    expect(classify(utxo(potDatum(terms, null), [[policy + terms.drawId, "1"]]), policy, 0)?.role).toBe("pot");
    expect(
      classify(utxo(shardDatum(terms, shard), [[policy + shardName(terms.drawId, 1), "1"]]), policy, 0)?.role,
    ).toBe("shard");
    expect(classify(utxo(orderDatum(terms, order), []), policy, 0)?.role).toBe("order");
  });

  it("no role: wrong token, extra token, an order holding a lottery token, no datum", () => {
    expect(classify(utxo(potDatum(terms, null), [[policy + shardName(terms.drawId, 0), "1"]]), policy, 0)).toBeNull();
    expect(
      classify(utxo(shardDatum(terms, shard), [[policy + shardName(terms.drawId, 0), "1"]]), policy, 0),
    ).toBeNull();
    expect(
      classify(utxo(potDatum(terms, null), [[policy + terms.drawId, "1"], [policy + "ee", "1"]]), policy, 0),
    ).toBeNull();
    expect(classify(utxo(orderDatum(terms, order), [[policy + terms.drawId, "1"]]), policy, 0)).toBeNull();
    expect(classify({ ...utxo({ int: 0n }, []), output: { address: "x", amount: [] } }, policy, 0)).toBeNull();
  });
});

describe("checkTerms: CreateDraw's rejections, with the reason", () => {
  const from = terms.closeTime - 3_600_000;
  const until = from + 20_000;
  const ok = () => checkTerms(terms, DEFAULT_PARAMS, from, until);

  it("accepts valid terms", () => expect(ok).not.toThrow());

  it("rejects each bound", () => {
    const bad: [Partial<DrawTerms>, RegExp][] = [
      [{ ticketPrice: LIMITS.minTicketPrice - 1n }, /ticket price below/],
      [{ ticketPrice: LIMITS.maxTicketPrice + 1n }, /above the maximum/],
      [{ seed: -1n }, /negative seed/],
      [{ potDeposit: LIMITS.minPotDeposit - 1n }, /deposit below/],
      [{ closeTime: terms.closeTime + 1 }, /whole second/],
    ];
    for (const [change, reason] of bad) {
      expect(() => checkTerms({ ...terms, ...change }, DEFAULT_PARAMS, from, until)).toThrow(reason);
    }
    expect(() => checkTerms(terms, { ...DEFAULT_PARAMS, pauseNewDraws: true }, from, until)).toThrow(/paused/);
    expect(() => checkTerms(terms, DEFAULT_PARAMS, from, terms.closeTime - 59_000)).toThrow(/shorter/);
    expect(() => checkTerms(terms, DEFAULT_PARAMS, terms.closeTime - 2_592_001_000, until)).toThrow(/longer/);
    expect(() => checkTerms(terms, { ...DEFAULT_PARAMS, minTicketPrice: 6_000_000 }, from, until)).toThrow(
      /below 6000000/,
    );
  });
});
