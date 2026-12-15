// Quote validity windows ("Validity and fees", wire contract v1).
//
// Intervals are [lowerSlot, upperSlotExclusive). A quote is issued only when a
// freshly observed tip is already inside the action's eligible phase:
//   lower = max(tip, phaseStart)        (= tip, since tip ≥ phaseStart is required)
//   upper = min(lower + 180, phaseEnd, admissionsEnd for create)
// and the window must leave at least 60 s of sign/inclusion headroom
// (upper − lower ≥ 60 one-second Preprod slots), else the quote is refused with
// the closing-window reason. Phase boundaries (C, M, R, admissions end) are
// slot inputs from the chain/manifest; nothing here derives them.

export const QUOTE_TTL_SLOTS = 180n;
export const MIN_HEADROOM_SLOTS = 60n;

export type Action =
  | "create" | "order" | "fill" | "cancel" | "contribute" | "claim" | "refund" | "close" | "reclaim" | "burnLosing"
  // worker / independent-operator actions
  | "merge" | "begin" | "progress" | "settle" | "sweep" | "discard";

/** Chain-derived facts about one draw. Slots are decimal strings. */
export type DrawFacts = {
  /** C: sale closes (exclusive end of create/order/fill). */
  closeSlot: string;
  /** M: contribution cutoff (exclusive end of contribute; merge from here). */
  sealEnd: string;
  /** R: timeout (begin/progress/settle end; refund/close start). */
  refundAt: string;
  soldOut: boolean;
  merged: boolean;
  settled: boolean;
  swept: boolean;
  claimed: boolean;
  closed: boolean;
  /** Receipts issued and not yet refunded or burned. */
  outstandingReceipts: number;
  /** For fill/cancel: whether the referenced order output is currently unspent and valid. */
  orderLive?: boolean;
};

/** Pilot factories carry both; a V2 (referenced) factory carries neither: no count, no deadline. */
export type FactoryFacts = { admissionsEnd?: string; remainingCreates?: number };

export type Window = { ok: true; lowerSlot: string; upperSlotExclusive: string };
export type Refusal = { ok: false; code: "wrong_phase" | "contention"; reason: string };

type Bounds = { start: bigint; end: bigint | null };

function refuse(reason: string, code: Refusal["code"] = "wrong_phase"): Refusal {
  return { ok: false, code, reason };
}

/** The phase interval [start, end) for `action`, or a refusal from state facts. */
export function phaseBounds(action: Action, draw: DrawFacts | null, factory: FactoryFacts | null): Bounds | Refusal {
  if (action === "create") {
    if (!factory) return refuse("no factory state");
    if (factory.remainingCreates !== undefined && factory.remainingCreates <= 0) return refuse("no draws remain in this release", "contention");
    return { start: 0n, end: factory.admissionsEnd === undefined ? null : BigInt(factory.admissionsEnd) };
  }
  if (!draw) return refuse("unknown draw");
  const C = BigInt(draw.closeSlot);
  const M = BigInt(draw.sealEnd);
  const R = BigInt(draw.refundAt);
  switch (action) {
    case "order":
      if (draw.soldOut) return refuse("sold out");
      return { start: 0n, end: C };
    case "fill":
      if (!draw.orderLive) return refuse("order is not live", "contention");
      if (draw.soldOut) return refuse("sold out");
      return { start: 0n, end: C };
    case "cancel":
      // Before or after close, sold out, reclaimed or paused; no live pot needed.
      if (!draw.orderLive) return refuse("order is not live", "contention");
      return { start: 0n, end: null };
    case "contribute":
      if (draw.merged) return refuse("root already merged");
      return { start: C, end: M };
    case "merge":
      if (draw.merged) return refuse("already merged", "contention");
      return { start: M, end: R };
    case "begin":
    case "progress":
    case "settle":
      if (!draw.merged) return refuse("root not merged");
      if (draw.settled) return refuse("already settled", "contention");
      return { start: M, end: R };
    case "refund":
      if (draw.settled) return refuse("draw settled; refund branch closed");
      if (draw.outstandingReceipts <= 0) return refuse("no outstanding receipts");
      return { start: R, end: null };
    case "close":
      if (draw.settled) return refuse("draw settled; use the successful path");
      if (draw.closed) return refuse("already closed", "contention");
      if (draw.outstandingReceipts > 0) return refuse("receipts still outstanding");
      return { start: R, end: null };
    case "sweep":
      if (!draw.settled) return refuse("not settled");
      if (draw.swept) return refuse("already swept", "contention");
      return { start: 0n, end: null };
    case "claim":
      if (!draw.settled || !draw.swept) return refuse("claim needs a settled and swept draw");
      if (draw.claimed) return refuse("already claimed", "contention");
      return { start: 0n, end: null };
    case "burnLosing":
      // Losing receipts retire against a Claimed pot that is still live to reference
      // (the pot's liveness is checked against expectedRefs by the service).
      if (!draw.settled) return refuse("not settled");
      if (!draw.claimed) return refuse("losing receipts retire after the prize is claimed");
      return { start: 0n, end: null };
    case "reclaim":
      if (!draw.claimed && !draw.closed) return refuse("reclaim needs a claimed or closed draw");
      return { start: 0n, end: null };
    case "discard":
      return { start: 0n, end: null };
  }
}

/** Compute a quote window for `action` at the freshly observed `tipSlot`. */
export function quoteWindow(
  action: Action,
  tipSlot: string,
  draw: DrawFacts | null,
  factory: FactoryFacts | null,
): Window | Refusal {
  const b = phaseBounds(action, draw, factory);
  if ("ok" in b) return b;
  const tip = BigInt(tipSlot);
  if (tip < b.start) return refuse(`${action} opens at slot ${b.start}; the tip is at ${tip}`);
  if (b.end !== null && tip >= b.end) return refuse(`${action} closed at slot ${b.end}`);
  const lower = tip > b.start ? tip : b.start;
  let upper = lower + QUOTE_TTL_SLOTS;
  if (b.end !== null && b.end < upper) upper = b.end;
  if (upper - lower < MIN_HEADROOM_SLOTS) {
    return refuse(
      `${action} window closes at slot ${upper}: ${upper - lower} s left, less than the ${MIN_HEADROOM_SLOTS} s needed to sign and include`,
    );
  }
  return { ok: true, lowerSlot: lower.toString(), upperSlotExclusive: upper.toString() };
}

/** User actions currently quotable for a draw (for GET /draws/:id admissibleActions). */
export function admissibleActions(tipSlot: string, draw: DrawFacts, actions: readonly Action[]): Action[] {
  return actions.filter((a) => quoteWindow(a, tipSlot, draw, null).ok);
}
