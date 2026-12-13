// Intent / transaction lifecycle as a pure transition function.
//
//   prepared → awaiting_lace → signed → submitted | delivery_unknown
//            → included → confirmed (depth ≥ 3, still reversible)
//
// Terminal-or-resolved outcomes: signature_refused (Lace refused, nothing was
// transmitted), quote_expired (unsigned quote past its window; 410),
// rejected_by_ledger (explicit rejection of the first delivery),
// included_script_failure (valid_contract = false; collateral consumed),
// competing_spend, expired_unseen. A rollback returns an included transaction
// to `submitted` and clears its derived effects.
//
// Rules from the contract that this module enforces:
//   • nothing here re-signs or rebuilds: there is no edge from a signed state
//     back to prepared; `canRebroadcast` only ever allows the same signed bytes;
//   • a 404 before expiry, or a single provider timeout, is not expiry;
//   • expired_unseen needs tip past validUntil AND the original hash unseen AND
//     the inputs resolved by a second synchronized source;
//   • chain evidence of inclusion wins over any earlier conclusion;
//   • recovery "rebuild" needs that same two-source reconciliation (see
//     `reconciled`); the wire statuses are projected by v1Status/v1Recovery.

export const CONFIRM_DEPTH = 3;

export type TxStatus =
  | "prepared"
  | "awaiting_lace"
  | "signature_refused"
  | "quote_expired"
  | "signed"
  | "submitted"
  | "delivery_unknown"
  | "rejected_by_ledger"
  | "included"
  | "included_script_failure"
  | "confirmed"
  | "competing_spend"
  | "expired_unseen";

export type Inclusion = { blockHash: string; slot: string; depth: number };

export type TxTrack = {
  status: TxStatus;
  txHash: string | null;
  /** Exclusive upper validity slot (decimal string). */
  validUntil: string;
  inclusion: Inclusion | null;
  validContract: boolean | null;
  collateralConsumed: boolean;
  effects: unknown | null;
  lastCheckedAt: string | null;
  rollbacks: number;
  /** Short machine reason for the latest non-progress observation. */
  note: string | null;
  /**
   * True once a not-seen observation was reconciled: tip past validUntil on
   * the primary and a second synchronized source, the original hash unseen,
   * and the inputs resolved. Only this (or expired_unseen/competing_spend,
   * which require the same evidence) unlocks recovery "rebuild" for a
   * rejected or expired transaction. Absent in older journal records = false.
   */
  reconciled?: boolean;
};

/** What a second, independently synchronized source reports. */
export type SecondSource = {
  tipSlot: string;
  seenOriginal: boolean;
  /** State of the transaction's inputs on that source. */
  inputs: "all_unspent" | "spent_by_other" | "spent_by_this" | "unknown";
};

export type TxEvent =
  | { type: "presented" }
  | { type: "signature_refused" }
  | { type: "quote_expired"; tipSlot: string }
  | { type: "witness_accepted"; txHash: string }
  | { type: "submit_accepted" }
  | { type: "submit_unknown"; reason: string }
  | { type: "submit_rejected"; reason: string }
  | { type: "included"; blockHash: string; slot: string; depth: number; validContract: boolean; effects?: unknown }
  | { type: "rolled_back" }
  | {
      type: "not_seen";
      /** Primary provider's tip. A 404 for the hash arrives as this event. */
      tipSlot: string;
      secondSource: SecondSource | null;
    }
  | { type: "provider_unavailable"; reason: string };

export type Transition = { ok: true; track: TxTrack; changed: boolean } | { ok: false; reason: string };

export function newTrack(validUntil: string): TxTrack {
  return {
    status: "prepared",
    txHash: null,
    validUntil,
    inclusion: null,
    validContract: null,
    collateralConsumed: false,
    effects: null,
    lastCheckedAt: null,
    rollbacks: 0,
    note: null,
    reconciled: false,
  };
}

type Verdict = { kind: "wait"; note: string } | { kind: "unspent" } | { kind: "spent_by_other" };

/** What a not-seen observation proves about a transaction bounded by `validUntil`. */
function notSeenVerdict(e: Extract<TxEvent, { type: "not_seen" }>, validUntil: string): Verdict {
  const until = BigInt(validUntil);
  if (BigInt(e.tipSlot) < until) return { kind: "wait", note: "not seen yet; still within validity" }; // a 404 before expiry is not expiry
  const second = e.secondSource;
  if (!second) return { kind: "wait", note: "past validity; awaiting a second source" };
  if (BigInt(second.tipSlot) < until) return { kind: "wait", note: "second source not past validity" };
  if (second.seenOriginal) return { kind: "wait", note: "second source sees the transaction" };
  if (second.inputs === "all_unspent") return { kind: "unspent" };
  if (second.inputs === "spent_by_other") return { kind: "spent_by_other" };
  return { kind: "wait", note: "inputs not resolved by a second source" };
}

/** Concluded off-chain without inclusion; reconciliation of the original hash may still be pending. */
const AWAITING_RECONCILE: TxStatus[] = ["rejected_by_ledger", "quote_expired", "signature_refused"];

const UNSIGNED: TxStatus[] = ["prepared", "awaiting_lace"];
/** Signed, not yet resolved: the transaction may still land. */
const IN_FLIGHT: TxStatus[] = ["signed", "submitted", "delivery_unknown"];
const ON_CHAIN: TxStatus[] = ["included", "confirmed", "included_script_failure"];
/** Signed and concluded off-chain; chain evidence of inclusion may still override. */
const CONCLUDED: TxStatus[] = ["rejected_by_ledger", "competing_spend", "expired_unseen"];

const ok = (track: TxTrack, changed = true): Transition => ({ ok: true, track, changed });
const no = (reason: string): Transition => ({ ok: false, reason });
const same = (t: TxTrack, note: string | null = t.note): Transition =>
  ok({ ...t, note }, note !== t.note);

export function transition(t: TxTrack, e: TxEvent, nowIso: string): Transition {
  const s = t.status;
  const checked = { ...t, lastCheckedAt: nowIso };
  switch (e.type) {
    case "presented":
      return s === "prepared" ? ok({ ...t, status: "awaiting_lace" }) : no(`cannot present from ${s}`);

    case "signature_refused":
      return UNSIGNED.includes(s) ? ok({ ...t, status: "signature_refused" }) : no(`no signature pending in ${s}`);

    case "quote_expired":
      if (!UNSIGNED.includes(s)) return no(`quote expiry only applies to unsigned intents, not ${s}`);
      return BigInt(e.tipSlot) >= BigInt(t.validUntil)
        ? ok({ ...t, status: "quote_expired" })
        : no("tip has not reached validUntil");

    case "witness_accepted":
      if (!UNSIGNED.includes(s)) return no(`cannot accept a witness in ${s}`);
      return ok({ ...t, status: "signed", txHash: e.txHash });

    case "submit_accepted":
      if (s === "signed" || s === "delivery_unknown") return ok({ ...checked, status: "submitted", note: null });
      if (s === "submitted" || ON_CHAIN.includes(s)) return ok(checked, false);
      return no(`unexpected submit acknowledgement in ${s}`);

    case "submit_unknown":
      if (s === "signed") return ok({ ...checked, status: "delivery_unknown", note: e.reason });
      if (IN_FLIGHT.includes(s) || ON_CHAIN.includes(s)) return same(checked, e.reason);
      return no(`no delivery in ${s}`);

    case "submit_rejected":
      // Only the first delivery's rejection is definite. After an unknown or an
      // accepted delivery, a rejection of a rebroadcast can mean the original
      // already spent its inputs, so keep tracking.
      if (s === "signed") return ok({ ...checked, status: "rejected_by_ledger", note: e.reason });
      if (s === "delivery_unknown" || s === "submitted" || ON_CHAIN.includes(s)) return same(checked, `rebroadcast rejected: ${e.reason}`);
      return no(`no delivery in ${s}`);

    case "included": {
      if (UNSIGNED.includes(s) || s === "signature_refused" || s === "quote_expired") return no(`no signed transaction in ${s}`);
      if (!Number.isInteger(e.depth) || e.depth < 1) return no("inclusion depth must be ≥ 1");
      const inclusion: Inclusion = { blockHash: e.blockHash, slot: e.slot, depth: e.depth };
      const note = CONCLUDED.includes(s) ? `chain shows inclusion after ${s}` : null;
      if (!e.validContract) {
        return ok({ ...checked, status: "included_script_failure", inclusion, validContract: false, collateralConsumed: true, effects: e.effects ?? null, note });
      }
      return ok({
        ...checked,
        status: e.depth >= CONFIRM_DEPTH ? "confirmed" : "included",
        inclusion,
        validContract: true,
        collateralConsumed: false,
        effects: e.effects ?? null,
        note,
      });
    }

    case "rolled_back":
      if (!ON_CHAIN.includes(s)) return no(`nothing to roll back in ${s}`);
      return ok({
        ...checked,
        status: "submitted",
        inclusion: null,
        validContract: null,
        collateralConsumed: false,
        effects: null,
        rollbacks: t.rollbacks + 1,
        note: "rolled back; tracking resumed",
      });

    case "provider_unavailable":
      // A single provider timeout or error never concludes anything.
      return same(t, `provider unavailable: ${e.reason}`);

    case "not_seen": {
      if (ON_CHAIN.includes(s)) {
        // The block we saw is gone from this provider's view; treat as a reorg only via rolled_back.
        return same(checked, "inclusion not visible on provider");
      }
      const v = notSeenVerdict(e, t.validUntil);
      if (AWAITING_RECONCILE.includes(s)) {
        if (t.reconciled) return ok(checked, false);
        return v.kind === "wait" ? same(checked, v.note) : ok({ ...checked, reconciled: true, note: null });
      }
      if (!IN_FLIGHT.includes(s)) return ok(checked, false);
      if (v.kind === "wait") return same(checked, v.note);
      return ok({ ...checked, status: v.kind === "spent_by_other" ? "competing_spend" : "expired_unseen", reconciled: true, note: null });
    }
  }
}

/** The same signed bytes may be sent again while the transaction can still land. */
export function canRebroadcast(t: TxTrack, tipSlot: string): boolean {
  return IN_FLIGHT.includes(t.status) && t.txHash !== null && BigInt(tipSlot) < BigInt(t.validUntil);
}

/**
 * A fresh, user-confirmed build of the same action is unlocked only when this
 * transaction cannot land and its effects are resolved.
 */
export function freshBuildUnlocked(t: TxTrack): boolean {
  return ["signature_refused", "quote_expired", "rejected_by_ledger", "competing_spend", "expired_unseen"].includes(t.status);
}

/** Unsigned and still within its window: counts against the live-intent cap. */
export function isLiveUnsigned(t: TxTrack, expiresAtMs: number, nowMs: number): boolean {
  return UNSIGNED.includes(t.status) && nowMs < expiresAtMs;
}

// ---- API v1 projection (GET /intents/:id, GET /tx/:hash, witness receipts) ----

export type V1TxStatus = "submitted" | "unknown" | "included" | "confirmed" | "rolledBack" | "rejected" | "failed" | "expired" | "conflict";
export type V1Effects = "verified" | "pending" | "mismatch";
export type V1Recovery = "track" | "rebuild" | "complete";

/** Effects are "verified" only when the reader said so after checking history; never inferred from inclusion. */
export function v1Effects(t: TxTrack): V1Effects {
  return t.effects === "verified" || t.effects === "mismatch" ? t.effects : "pending";
}

export function v1Status(t: TxTrack): V1TxStatus {
  switch (t.status) {
    case "prepared":
    case "awaiting_lace":
    case "signed":
    case "delivery_unknown":
      return "unknown";
    case "submitted":
      return t.rollbacks > 0 ? "rolledBack" : "submitted";
    case "included":
      return "included";
    case "confirmed":
      // Depth alone is not confirmation: the action's effects must be verified too.
      return v1Effects(t) === "verified" ? "confirmed" : "included";
    case "included_script_failure":
      return "failed";
    case "rejected_by_ledger":
    case "signature_refused":
      return "rejected";
    case "quote_expired":
    case "expired_unseen":
      return "expired";
    case "competing_spend":
      return "conflict";
  }
}

/**
 * "complete": confirmed with verified effects. "rebuild": this transaction
 * provably cannot land (reconciled on two sources past validUntil, or a
 * script failure buried at confirmation depth). Everything else — including a
 * 404, a timeout or elapsed wall time — is "track".
 */
export function v1Recovery(t: TxTrack): V1Recovery {
  switch (t.status) {
    case "confirmed":
      return v1Effects(t) === "verified" ? "complete" : "track";
    case "included_script_failure":
      return (t.inclusion?.depth ?? 0) >= CONFIRM_DEPTH ? "rebuild" : "track";
    case "expired_unseen":
    case "competing_spend":
      return "rebuild";
    case "rejected_by_ledger":
    case "quote_expired":
    case "signature_refused":
      return t.reconciled === true ? "rebuild" : "track";
    default:
      return "track";
  }
}
