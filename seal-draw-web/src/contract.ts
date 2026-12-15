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
export type Deployment = Manifest & {
  manifestDigest: string;
  capabilities: Action[];
  remainingCreates: number;
  admissionsEnd: string;
  factoryRef: string;
  settingsRef?: string;
};
export type Context = {
  csrfToken: string;
  identity: { ok: boolean; magic: number; systemStart: number; pinnedBlock: string };
  tip: Tip;
  deployment: Deployment | null;
  service: {
    fresh: boolean;
    writeMode: "open" | "exits" | "disabled";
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
export type Order = { drawId: string; ref: string; holderHex: string; actions: Action[] };
export type Receipt = { drawId: string; ref: string; unit: string; index: number; actions: Action[] };
export type CreatorDraw = { drawId: string; actions: Action[] };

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
export const maxFee = "2000000";
export const hashPattern = /^[0-9a-f]{64}$/;
export const refPattern = /^[0-9a-f]{64}#(0|[1-9][0-9]{0,4})$/;
export const drawPattern = /^[0-9a-f]{48}$/;
export const exits = ["cancel", "claim", "refund", "close", "reclaim", "burnLosing"];
export function allow(ctx: Context, action: Action) {
  return (
    ctx.service.fresh &&
    ctx.deployment?.capabilities.includes(action) &&
    (action !== "create" || refPattern.test(ctx.deployment.settingsRef ?? "")) &&
    (ctx.service.writeMode === "open" || (ctx.service.writeMode === "exits" && exits.includes(action)))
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
