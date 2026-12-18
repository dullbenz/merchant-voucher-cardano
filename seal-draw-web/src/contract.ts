import { CONFIGURED_OK, NETWORK, type Network } from "./network";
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
/**
 * A release's preset: what every draw shares and the hard bounds of what a
 * creator chooses. Amounts are lovelace as decimal strings, durations seconds.
 */
export type Preset = {
  id: string;
  receiptAda: string;
  seed: string;
  potReserve: string;
  rootReserve: string;
  verifyReserve: string;
  minPrice: string;
  maxPrice: string;
  sealSeconds: number;
  refundSeconds: number;
  /** Assumed attacker squarings per second (twice the fastest known hardware). */
  rate: number;
  minSaleSeconds: number;
  maxSaleSeconds: number;
  capacity: number;
};
/** A draw's terms: the preset with the draw's own ticket price, cap and VDF iterations. */
export type Terms = Preset & { price: string; iterations: number };

/**
 * A draw's seal end, refund time (ms) and T from its sale, as the contract
 * computes them: a sale longer than the seal window W gets a window of W
 * after close, a shorter one none; T = min(sale, W) × rate.
 */
export function drawTiming(p: Preset, opensMs: number, closeMs: number) {
  const sale = closeMs - opensMs;
  const w = p.sealSeconds * 1000;
  const sealEnd = sale > w ? closeMs + w : closeMs;
  return { sealEnd, refundAt: sealEnd + p.refundSeconds * 1000, iterations: Math.floor((Math.min(sale, w) * p.rate) / 1000) };
}

/** Do a live draw's seal end, refund time (slots) and T fit the release's rule? */
export function timingFits(p: Preset, closeSlot: bigint, sealEnd: bigint, refundAt: bigint, iterations: number) {
  const w = BigInt(p.sealSeconds);
  const most = p.sealSeconds * p.rate;
  const sealed = sealEnd === closeSlot + w;
  return (
    (sealed || sealEnd === closeSlot) &&
    refundAt === sealEnd + BigInt(p.refundSeconds) &&
    Number.isSafeInteger(iterations) &&
    iterations >= 1 &&
    (sealed ? iterations === most : iterations <= most)
  );
}
export type Manifest = {
  id: string;
  network: string;
  policy: string;
  scriptHex: string;
  factoryHex: string;
  factoryUnit: string;
  verifierHash: string;
  scriptRefs: string[];
  preset: Preset;
};
export type WriteMode = "open" | "exits" | "disabled";
/** The live protocol Settings: they can only narrow the preset's bounds. */
export type Settings = { paused: boolean; minPrice: string; minSaleSeconds: number; maxSaleSeconds: number };
export type Deployment = Manifest & {
  manifestDigest: string;
  capabilities: Action[];
  factoryRef: string;
  settingsRef?: string;
  settings?: Settings;
};
export type Context = {
  csrfToken: string;
  identity: { ok: boolean; network: string; magic: number; systemStart: number; pinnedBlock: string };
  tip: Tip;
  deployment: Deployment | null;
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
  terms: Terms;
  phase: "sale" | "seal" | "verifying" | "settled" | "claimable" | "claimed" | "refund" | "closed";
  issued: number;
  /** Shard splits so far: each cost its ticket 1 ADA of the prize (the split reward). */
  splits: number;
  /** Shards still on chain. */
  shards: number;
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
export type Order = { drawId: string; ref: string; holderHex: string; actions: Action[]; deploymentId?: string };
/**
 * A ticket receipt: `index` within its shard `node`; `nodeRef` that shard's
 * live state; `ticket` the draw-wide position once the shards are merged
 * (the number the winner is drawn from).
 */
export type Receipt = {
  drawId: string;
  ref: string;
  unit: string;
  index: number;
  node: number;
  nodeRef?: string;
  ticket?: number;
  actions: Action[];
  deploymentId?: string;
};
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
  /** Client-side only, for the review: the receipt's shard and draw-wide ticket. */
  shardRef?: string;
  ticket?: number;
  holderHex?: string;
};
/** The release preset every V3 build signs for (draw.ak constants; timing from the release). */
export const PRESET_ID = "3";
export const presetAmounts = {
  receiptAda: "3000000",
  seed: "3000000",
  potReserve: "8000000",
  rootReserve: "3000000",
  verifyReserve: "12000000",
  minPrice: "7000000",
  maxPrice: "100000000000",
  minSaleSeconds: 600,
  maxSaleSeconds: 2592000,
} as const;
/**
 * The shard tree (draw.ak): a fill may split a shard into two children. The
 * splitting ticket pays both child deposits and a 1 ADA reward to whoever
 * submits it, 7 ADA in all, which is why a ticket costs at least 7 ADA.
 */
export const TREE = { maxNode: 1023, splitCost: 7_000_000n, splitReward: 1_000_000n } as const;
/** Receipt names hold a zero-based index in 3 bytes: a draw issues at most 2^24 tickets. */
export const MAX_TICKETS = 16777216;
/** What a creator locks when opening a draw, before fees: pot reserve + prize seed + ticket reserve. */
export const creatorLock = (p: Preset) => BigInt(p.potReserve) + BigInt(p.seed) + BigInt(p.rootReserve);
/** What one ticket order locks: the draw's price plus the ADA that travels with the receipt. */
export const orderLock = (t: Terms) => BigInt(t.price) + BigInt(t.receiptAda);
/**
 * A creator's optional ticket cap, as typed. Blank means no cap (the encoding
 * bound, not a business limit); otherwise a canonical whole number from 1 to
 * 2^24. Nothing else is accepted or rounded.
 */
export function capInput(value: string): { ok: boolean; maxIssued?: string } {
  const v = value.trim();
  if (v === "") return { ok: true };
  if (!/^[1-9][0-9]{0,7}$/.test(v) || Number(v) > MAX_TICKETS) return { ok: false };
  return { ok: true, maxIssued: v };
}
/** A price typed in ADA (up to 6 decimals) as lovelace, or null. */
export function priceInput(value: string): string | null {
  const m = /^(0|[1-9][0-9]{0,8})(?:\.([0-9]{1,6}))?$/.exec(value.trim());
  if (!m) return null;
  const lovelace = BigInt(m[1]) * 1000000n + BigInt((m[2] ?? "").padEnd(6, "0"));
  return lovelace > 0n ? String(lovelace) : null;
}
/** Bounds a new draw must meet now: the preset's, narrowed by the live Settings. */
export function createBounds(d: Deployment) {
  const p = d.preset;
  const s = d.settings;
  const max = (a: bigint, b: bigint) => (a > b ? a : b);
  return {
    minPrice: s ? max(BigInt(p.minPrice), BigInt(s.minPrice)) : BigInt(p.minPrice),
    maxPrice: BigInt(p.maxPrice),
    minSaleSeconds: s ? Math.max(p.minSaleSeconds, s.minSaleSeconds) : p.minSaleSeconds,
    maxSaleSeconds: s ? Math.min(p.maxSaleSeconds, s.maxSaleSeconds) : p.maxSaleSeconds,
    paused: !s || s.paused,
  };
}
export const maxFee = "2000000";
export const hashPattern = /^[0-9a-f]{64}$/;
export const refPattern = /^[0-9a-f]{64}#(0|[1-9][0-9]{0,4})$/;
export const drawPattern = /^[0-9a-f]{48}$/;
export const exits = ["cancel", "claim", "refund", "close", "reclaim", "burnLosing"];

/** A draw's terms: the release preset, with its own price within the bounds and its own cap. */
export function termsMatch(terms: Terms, d: Deployment) {
  const { price, capacity, iterations, ...rest } = terms;
  const { capacity: bound, ...want } = d.preset;
  return (
    equal(rest, want) &&
    Number.isSafeInteger(iterations) &&
    iterations >= 1 &&
    iterations <= d.preset.sealSeconds * d.preset.rate &&
    typeof price === "string" &&
    /^[1-9][0-9]{0,19}$/.test(price) &&
    BigInt(price) >= BigInt(d.preset.minPrice) &&
    BigInt(price) <= BigInt(d.preset.maxPrice) &&
    Number.isSafeInteger(capacity) &&
    capacity >= 1 &&
    capacity <= bound
  );
}
/** May the user take `action` now on the current release? */
export function allow(ctx: Context, action: Action) {
  const d = ctx.deployment;
  if (!d || !ctx.service.fresh || !d.capabilities.includes(action)) return false;
  const mode = ctx.service.writeMode;
  return (
    (action !== "create" || (refPattern.test(d.settingsRef ?? "") && !createBounds(d).paused)) &&
    (mode === "open" || (mode === "exits" && exits.includes(action)))
  );
}
/** The service reports exactly this build's network, and its pinned identity. */
export function onNetwork(ctx: Context, net: Network = NETWORK) {
  return (
    CONFIGURED_OK &&
    ctx.identity.ok &&
    ctx.identity.network === net.name &&
    ctx.identity.magic === net.magic &&
    ctx.identity.systemStart === net.systemStart &&
    ctx.identity.pinnedBlock === net.pinnedBlock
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
  return onNetwork(ctx) && ctx.service.fresh && liveTip(ctx.tip);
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
