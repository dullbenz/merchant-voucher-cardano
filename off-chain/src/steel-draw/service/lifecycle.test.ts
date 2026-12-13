import { describe, expect, it } from "vitest";

import {
  canRebroadcast,
  freshBuildUnlocked,
  newTrack,
  transition,
  type SecondSource,
  type TxEvent,
  type TxStatus,
  type TxTrack,
} from "./lifecycle.js";

const NOW = "2026-12-13T00:00:00.000Z";
const HASH = "ab".repeat(32);
const UNTIL = "1000";

function run(t: TxTrack, ...events: TxEvent[]): TxTrack {
  for (const e of events) {
    const r = transition(t, e, NOW);
    if (!r.ok) throw new Error(r.reason);
    t = r.track;
  }
  return t;
}
const at = (status: TxStatus): TxTrack => ({ ...newTrack(UNTIL), status, txHash: status === "prepared" || status === "awaiting_lace" ? null : HASH });
const second = (o: Partial<SecondSource> = {}): SecondSource => ({ tipSlot: "1001", seenOriginal: false, inputs: "all_unspent", ...o });

describe("happy path", () => {
  it("prepared → awaiting Lace → signed → submitted → included → confirmed at depth 3", () => {
    let t = run(newTrack(UNTIL), { type: "presented" }, { type: "witness_accepted", txHash: HASH }, { type: "submit_accepted" });
    expect(t.status).toBe("submitted");
    t = run(t, { type: "included", blockHash: "bh", slot: "900", depth: 1, validContract: true });
    expect(t.status).toBe("included");
    t = run(t, { type: "included", blockHash: "bh", slot: "900", depth: 2, validContract: true });
    expect(t.status).toBe("included");
    t = run(t, { type: "included", blockHash: "bh", slot: "900", depth: 3, validContract: true });
    expect(t.status).toBe("confirmed");
    expect(t.inclusion).toEqual({ blockHash: "bh", slot: "900", depth: 3 });
  });

  it("a submit timeout is delivery_unknown, then an ack moves it to submitted", () => {
    const t = run(at("signed"), { type: "submit_unknown", reason: "timeout" });
    expect(t.status).toBe("delivery_unknown");
    expect(run(t, { type: "submit_accepted" }).status).toBe("submitted");
  });
});

describe("never re-sign or rebuild", () => {
  it("has no edge from a signed state back to unsigned", () => {
    for (const s of ["signed", "submitted", "delivery_unknown", "included", "confirmed"] as TxStatus[]) {
      expect(transition(at(s), { type: "witness_accepted", txHash: "cd".repeat(32) }, NOW).ok).toBe(false);
      expect(transition(at(s), { type: "presented" }, NOW).ok).toBe(false);
      expect(transition(at(s), { type: "quote_expired", tipSlot: "5000" }, NOW).ok).toBe(false);
    }
  });

  it("rebroadcast of the same bytes only while in flight and before validUntil", () => {
    expect(canRebroadcast(at("delivery_unknown"), "999")).toBe(true);
    expect(canRebroadcast(at("submitted"), "999")).toBe(true);
    expect(canRebroadcast(at("delivery_unknown"), "1000")).toBe(false);
    expect(canRebroadcast(at("included"), "10")).toBe(false);
    expect(canRebroadcast(at("awaiting_lace"), "10")).toBe(false);
  });

  it("unlocks a fresh build only once the first cannot land", () => {
    for (const s of ["signed", "submitted", "delivery_unknown", "included", "confirmed", "included_script_failure", "awaiting_lace"] as TxStatus[]) {
      expect(freshBuildUnlocked(at(s))).toBe(false);
    }
    for (const s of ["signature_refused", "quote_expired", "rejected_by_ledger", "competing_spend", "expired_unseen"] as TxStatus[]) {
      expect(freshBuildUnlocked(at(s))).toBe(true);
    }
  });
});

describe("expiry is never inferred from one weak signal", () => {
  it("a 404 (not seen) before validUntil is not expiry", () => {
    const t = run(at("submitted"), { type: "not_seen", tipSlot: "999", secondSource: second({ tipSlot: "999" }) });
    expect(t.status).toBe("submitted");
    expect(t.note).toContain("within validity");
  });

  it("a single provider timeout is not expiry, even far past validUntil", () => {
    const t = run(at("delivery_unknown"), { type: "provider_unavailable", reason: "timeout" });
    expect(t.status).toBe("delivery_unknown");
  });

  it("past validUntil without a second source stays tracked", () => {
    expect(run(at("submitted"), { type: "not_seen", tipSlot: "5000", secondSource: null }).status).toBe("submitted");
  });

  it("a second source that is behind, sees the tx, or has unresolved inputs is not enough", () => {
    for (const s of [second({ tipSlot: "999" }), second({ seenOriginal: true }), second({ inputs: "unknown" }), second({ inputs: "spent_by_this" })]) {
      expect(run(at("delivery_unknown"), { type: "not_seen", tipSlot: "5000", secondSource: s }).status).toBe("delivery_unknown");
    }
  });

  it("expired_unseen at exactly tip = validUntil on both sources with inputs unspent", () => {
    const t = run(at("submitted"), { type: "not_seen", tipSlot: "1000", secondSource: second({ tipSlot: "1000" }) });
    expect(t.status).toBe("expired_unseen");
  });

  it("competing spend when the second source shows inputs spent by another tx", () => {
    const t = run(at("delivery_unknown"), { type: "not_seen", tipSlot: "1001", secondSource: second({ inputs: "spent_by_other" }) });
    expect(t.status).toBe("competing_spend");
  });

  it("an unsigned quote expires at tip ≥ validUntil only", () => {
    expect(transition(at("awaiting_lace"), { type: "quote_expired", tipSlot: "999" }, NOW).ok).toBe(false);
    expect(run(at("awaiting_lace"), { type: "quote_expired", tipSlot: "1000" }).status).toBe("quote_expired");
  });
});

describe("rejections, failures and reorgs", () => {
  it("first-delivery rejection is definite; a rebroadcast rejection after unknown is not", () => {
    expect(run(at("signed"), { type: "submit_rejected", reason: "BadInputs" }).status).toBe("rejected_by_ledger");
    expect(run(at("delivery_unknown"), { type: "submit_rejected", reason: "BadInputs" }).status).toBe("delivery_unknown");
    expect(run(at("submitted"), { type: "submit_rejected", reason: "BadInputs" }).status).toBe("submitted");
  });

  it("Lace refusal before transmission is distinct", () => {
    expect(run(at("awaiting_lace"), { type: "signature_refused" }).status).toBe("signature_refused");
    expect(transition(at("signed"), { type: "signature_refused" }, NOW).ok).toBe(false);
  });

  it("included with valid_contract = false records collateral consumption", () => {
    const t = run(at("submitted"), { type: "included", blockHash: "bh", slot: "900", depth: 5, validContract: false });
    expect(t.status).toBe("included_script_failure");
    expect(t.collateralConsumed).toBe(true);
    expect(t.validContract).toBe(false);
  });

  it("rollback clears derived effects and resumes tracking", () => {
    const conf = run(at("submitted"), { type: "included", blockHash: "bh", slot: "900", depth: 3, validContract: true, effects: { receipts: 1 } });
    expect(conf.effects).toEqual({ receipts: 1 });
    const back = run(conf, { type: "rolled_back" });
    expect(back).toMatchObject({ status: "submitted", inclusion: null, effects: null, validContract: null, rollbacks: 1 });
    expect(run(back, { type: "included", blockHash: "bh2", slot: "905", depth: 1, validContract: true }).status).toBe("included");
    expect(transition(at("submitted"), { type: "rolled_back" }, NOW).ok).toBe(false);
  });

  it("chain evidence of inclusion overrides an earlier off-chain conclusion", () => {
    const t = run(at("expired_unseen"), { type: "included", blockHash: "bh", slot: "990", depth: 1, validContract: true });
    expect(t.status).toBe("included");
    expect(t.note).toContain("after expired_unseen");
  });

  it("refuses inclusion for an unsigned intent and nonsense depth", () => {
    expect(transition(at("awaiting_lace"), { type: "included", blockHash: "b", slot: "1", depth: 1, validContract: true }, NOW).ok).toBe(false);
    expect(transition(at("submitted"), { type: "included", blockHash: "b", slot: "1", depth: 0, validContract: true }, NOW).ok).toBe(false);
  });
});
