export type Tip = { slot: string; hash: string; observedAt: string };
export type Action =
  | "create"
  | "order"
  | "fill"
  | "cancel"
  | "contribute"
  | "claim"
  | "refund"
  | "close"
  | "reclaim"
  | "burnLosing";
export type Preset = {
  id: string;
  price: string;
  receiptAda: string;
  seed: string;
  potReserve: string;
  rootReserve: string;
  capacity: number;
  saleSeconds: number;
  sealSeconds: number;
  refundSeconds: number;
  iterations: number;
};
export type Manifest = {
  id: string;
  policy: string;
  scriptHex: string;
  factoryHex: string;
  factoryUnit: string;
  scriptRefs: string[];
  preset: Preset;
};
export type WriteMode = "open" | "exits" | "disabled";
export type Deployment = Manifest & {
  manifestDigest: string;
  capabilities: Action[];
  /** "counted": the pilot's factory, spent by each create, with a count and deadline. "referenced": V2. */
  factoryMode?: "counted" | "referenced";
  /** Pilot only. */
  remainingCreates?: number;
  /** Pilot only. */
  admissionsEnd?: string;
  factoryRef: string;
  settingsRef?: string;
};
/** An older pinned release: no new draws; its open draws run to their end. */
export type LegacyDeployment = Deployment & { writeMode: WriteMode; phase: "drain" | "recovery" };
export type Context = {
  csrfToken: string;
  identity: { ok: boolean; magic: number; systemStart: number; pinnedBlock: string };
  tip: Tip;
  deployment: Deployment | null;
  legacyDeployments?: LegacyDeployment[];
  service: {
    fresh: boolean;
    writeMode: WriteMode;
    workerStatus: "online" | "paused" | "unknown";
  };
};
export type Draw = {
  id: string;
  deploymentId: string;
  stateRef: string;
  nodeRef?: string;
  terms: Preset;
  phase: "sale" | "seal" | "verifying" | "settled" | "claimable" | "claimed" | "refund" | "closed";
  issued: number;
  prizeLovelace: string;
  closeSlot: string;
  sealEnd: string;
  refundAt: string;
  closeTime: string;
  sealEndTime: string;
  refundTime: string;
  contributions: { hash: string; lower: string; upper: string; included: string }[];
  verification: { stage: string; checkpoints: number; lastHash?: string };
  winner?: number;
  admissibleActions: Action[];
  historyAvailable?: boolean;
  historyCursor?: string;
  orders?: Order[];
  tip: Tip;
};
/** Positions carry the release that holds them; every action on one is built for that release only. */
export type Order = { drawId: string; ref: string; holderHex: string; actions: Action[]; deploymentId?: string };
export type Receipt = { drawId: string; ref: string; unit: string; index: number; actions: Action[]; deploymentId?: string };
export type CreatorDraw = { drawId: string; actions: Action[]; deploymentId?: string };

export type Output = {
  addressHex: string;
  lovelace: string;
  assets: Record<string, string>;
  datumHash?: string;
};
export type Intent = {
  id: string;
  action: Action;
  bodyHash: string;
  unsignedTxCbor: string;
  requiredSigners: string[];
  inputs: string[];
  outputs: Output[];
  expectedEffects: { drawId: string; description: string };
  feeLovelace: string;
  totalCollateral: string;
  collateralReturn: Output | null;
  walletNet: string;
  validFrom: string;
  validUntil: string;
  expiresAt: string;
  tip: Tip;
  manifestDigest: string;
};
export type Tx = {
  id?: string;
  txHash: string;
  action: Action;
  drawId: string;
  status:
    | "submitted"
    | "unknown"
    | "included"
    | "confirmed"
    | "rolledBack"
    | "rejected"
    | "failed"
    | "expired"
    | "conflict";
  validUntil: string;
  inclusion: null | { blockHash: string; slot: string; depth: number };
  validContract: boolean | null;
  effects: "verified" | "pending" | "mismatch";
  lastCheckedAt: string;
  recovery: "track" | "rebuild" | "complete";
};

export const walletEventNames = {
  "order-filled": "Order filled",
  "order-cancelled": "Order cancelled",
  "receipt-issued": "Receipt issued",
  "receipt-claimed": "Prize claimed",
  "receipt-refunded": "Receipt refunded",
  "draw-created": "Draw created",
  "draw-reclaimed": "Reserves reclaimed",
} as const;
export type WalletHistoryEvent = {
  kind: keyof typeof walletEventNames;
  drawId: string;
  txHash: string;
  confirmedAt: string;
  orderRef?: string;
  ticket?: number;
};
export type WalletHistory = {
  state: "loading" | "ready" | "partial" | "unavailable";
  rows: WalletHistoryEvent[];
};

export type Positions = {
  orders: Order[];
  receipts: Receipt[];
  creatorDraws: CreatorDraw[];
  past: Tx[];
  nextCursor: string | null;
  asOf: string;
};
export type Binding = {
  bindingId: string | null;
  expiresAt: string | null;
  networkState: "verified" | "unverified" | "awaitingFunding";
  matchedRefs: string[];
  verifiedAvailable: string;
  complete: boolean;
  collateralState: "ready" | "missing";
  nextCursor?: string | null;
  tip: Tip;
};
export type Request = {
  /** The pinned release this request is built, reviewed and signed for. */
  deploymentId: string;
  action: Action;
  params: Record<string, string | number>;
  expectedRefs: string[];
  draw?: Draw;
  holderHex?: string;
};
export const preset: Omit<Preset, "id"> = {
  price: "5000000",
  receiptAda: "3000000",
  seed: "3000000",
  potReserve: "8000000",
  rootReserve: "3000000",
  capacity: 8,
  saleSeconds: 900,
  sealSeconds: 180,
  refundSeconds: 7200,
  iterations: 1024,
};
/** Receipt names hold a zero-based index in 3 bytes: a V2 draw issues at most 2^24 tickets. */
export const MAX_TICKETS = 16777216;
/** V2's preset: the pilot's values; capacity is the encoding bound, the most a creator may choose. */
export const presetV2: Omit<Preset, "id"> = { ...preset, capacity: MAX_TICKETS };
/**
 * A creator's optional ticket cap for a V2 draw, as typed. Blank means no cap
 * (the 2^24 encoding bound, not a business limit); otherwise a canonical
 * whole number from 1 to 2^24. Nothing else is accepted or rounded.
 */
export function capInput(value: string): { ok: boolean; maxIssued?: string } {
  const v = value.trim();
  if (v === "") return { ok: true };
  if (!/^[1-9][0-9]{0,7}$/.test(v) || Number(v) > MAX_TICKETS) return { ok: false };
  return { ok: true, maxIssued: v };
}
export const maxFee = "2000000";
export const hashPattern = /^[0-9a-f]{64}$/;
export const refPattern = /^[0-9a-f]{64}#(0|[1-9][0-9]{0,4})$/;
export const drawPattern = /^[0-9a-f]{48}$/;
export const exits = ["cancel", "claim", "refund", "close", "reclaim", "burnLosing"];

/** 1: the pilot (counted factory). 2: V2 (referenced factory, creator-chosen capacity). */
export function releaseOf(d: Deployment): 1 | 2 {
  return d.factoryMode === "referenced" ? 2 : 1;
}
export function presetFor(d: Deployment): Preset {
  return releaseOf(d) === 2 ? { ...presetV2, id: "2" } : { ...preset, id: "1" };
}
/** The served deployment with this ID (current or older pinned release), or null. Never a guess. */
export function deploymentFor(ctx: Context, id?: string): Deployment | LegacyDeployment | null {
  if (!id || ctx.deployment?.id === id) return ctx.deployment;
  return ctx.legacyDeployments?.find((d) => d.id === id) ?? null;
}
export function isLegacy(d: Deployment | LegacyDeployment): d is LegacyDeployment {
  return "phase" in d;
}
/** A draw's terms are its release's preset, with its own capacity: 8 in the pilot, 1 .. 2^24 in V2. */
export function termsMatch(terms: Preset, d: Deployment) {
  const p = presetFor(d);
  const { capacity, ...rest } = terms;
  const { capacity: bound, ...want } = p;
  return (
    equal(rest, want) &&
    Number.isSafeInteger(capacity) &&
    capacity >= 1 &&
    (releaseOf(d) === 1 ? capacity === bound : capacity <= bound)
  );
}
/**
 * May the user take `action` now on the release `deploymentId` names (default
 * current)? An older release never creates; in recovery it takes no new orders.
 */
export function allow(ctx: Context, action: Action, deploymentId?: string) {
  const d = deploymentFor(ctx, deploymentId);
  if (!d || !ctx.service.fresh || !d.capabilities.includes(action)) return false;
  const mode = isLegacy(d) ? d.writeMode : ctx.service.writeMode;
  if (isLegacy(d) && (action === "create" || (d.phase === "recovery" && action === "order"))) return false;
  return (
    (action !== "create" || refPattern.test(d.settingsRef ?? "")) &&
    (mode === "open" || (mode === "exits" && exits.includes(action)))
  );
}
export function preprod(ctx: Context) {
  return (
    ctx.identity.ok &&
    ctx.identity.magic === 1 &&
    ctx.identity.systemStart === 1654041600 &&
    ctx.identity.pinnedBlock === "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8"
  );
}
export function liveTip(tip: Tip) {
  return (
    !!tip &&
    hashPattern.test(tip.hash) &&
    /^\d+$/.test(tip.slot) &&
    Math.abs(Date.now() - Date.parse(tip.observedAt)) < 120000
  );
}
export function fresh(ctx: Context) {
  return preprod(ctx) && ctx.service.fresh && liveTip(ctx.tip);
}
export function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => [k, sorted(v)]),
    );
  }
  return value;
}
export function equal(a: unknown, b: unknown) {
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}
export function check(
  ok: unknown,
  message = "The transaction doesn’t match your request. Refresh before continuing.",
): asserts ok {
  if (!ok) throw new Error(message);
}
export function confirmed(tx: Tx) {
  return (
    tx.status === "confirmed" &&
    tx.validContract === true &&
    tx.effects === "verified" &&
    !!tx.inclusion &&
    Number.isInteger(tx.inclusion.depth) &&
    tx.inclusion.depth >= 3 &&
    /^\d+$/.test(tx.inclusion.slot) &&
    /^\d+$/.test(tx.validUntil) &&
    BigInt(tx.inclusion.slot) < BigInt(tx.validUntil) &&
    hashPattern.test(tx.inclusion.blockHash)
  );
}
export function active(tx: Tx) {
  return (
    !confirmed(tx) &&
    !(tx.recovery === "rebuild" && ["rejected", "expired", "conflict", "failed"].includes(tx.status))
  );
}
export function label(tx: Tx) {
  if (confirmed(tx)) return "Confirmed";
  if (tx.validContract === false || tx.status === "failed") return "Script failed · check collateral";
  if (tx.effects === "mismatch") return "Unexpected result · checking";
  if (tx.status === "confirmed") return "Checking confirmation";
  return {
    submitted: "Submitted",
    unknown: "Checking submission",
    included: "Included",
    rolledBack: "Chain rollback · rechecking",
    rejected: "Rejected",
    expired: "Expired",
    conflict: "Another transaction used this input",
  }[tx.status];
}
