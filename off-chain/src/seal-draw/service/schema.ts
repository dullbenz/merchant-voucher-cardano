// Strict request validators for wire contract v1. Every object rejects unknown
// fields. Hashes and CBOR are lowercase hex; refs are `<64 hex>#<index>`;
// lovelace and slot quantities are unsigned decimal strings. Failures throw an
// ApiError (400, or 413 for size); nothing is coerced.
import { ApiError } from "./errors.js";

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_UTXO_PAGE = 50;
export const MAX_DRAW_PAGE = 25;
/** Receipt names hold a 3-byte zero-based ticket index: at most 2^24 tickets per draw. */
export const MAX_TICKETS = 16_777_216n;

const REF = /^[0-9a-f]{64}#(0|[1-9]\d{0,9})$/;
const HEX = /^(?:[0-9a-f]{2})*$/;
const HASH32 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9]\d{0,19})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A draw ID: the 24-byte draw hash. */
const DRAW_ID = /^[0-9a-f]{48}$/;
// policy ID (28 bytes) followed by an asset name of 0..32 bytes.
const UNIT = /^[0-9a-f]{56}(?:[0-9a-f]{2}){0,32}$/;

function bad(message: string): never {
  throw new ApiError("malformed", message);
}

type Obj = Record<string, unknown>;

function object(v: unknown, at: string, required: readonly string[], optional: readonly string[] = []): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) bad(`${at} must be an object`);
  const o = v as Obj;
  const allowed = new Set([...required, ...optional]);
  for (const k of Object.keys(o)) {
    if (!allowed.has(k)) throw new ApiError("unknown_field", `${at}: unknown field "${k}"`);
  }
  for (const k of required) if (!(k in o)) bad(`${at}.${k} is required`);
  return o;
}

function str(v: unknown, at: string, re: RegExp, what: string): string {
  if (typeof v !== "string" || !re.test(v)) bad(`${at} must be ${what}`);
  return v;
}

export const ref = (v: unknown, at: string) => str(v, at, REF, "a ref (64 lowercase hex, '#', decimal index)");
export const hex = (v: unknown, at: string) => str(v, at, HEX, "lowercase even-length hex");
export const hash32 = (v: unknown, at: string) => str(v, at, HASH32, "64 lowercase hex");
export const decimal = (v: unknown, at: string) => str(v, at, DECIMAL, "an unsigned decimal string");
export const opaqueId = (v: unknown, at: string) => str(v, at, OPAQUE_ID, "an opaque identifier");
export const unit = (v: unknown, at: string) => str(v, at, UNIT, "a policy ID + asset name in lowercase hex");
export const drawId = (v: unknown, at: string) => str(v, at, DRAW_ID, "a draw ID (48 lowercase hex)");

function nonEmptyHex(v: unknown, at: string): string {
  const h = hex(v, at);
  if (h.length === 0) bad(`${at} must not be empty`);
  return h;
}

function refList(v: unknown, at: string, max: number): string[] {
  if (!Array.isArray(v)) bad(`${at} must be an array`);
  if (v.length > max) bad(`${at} has more than ${max} entries`);
  const out = v.map((x, i) => ref(x, `${at}[${i}]`));
  if (new Set(out).size !== out.length) bad(`${at} has duplicate refs`);
  return out;
}

/** Idempotency-Key header: a UUID. Lowercase only, so one key has one spelling. */
export function idempotencyKey(v: string | string[] | undefined): string {
  if (typeof v !== "string") bad("Idempotency-Key header (UUID) is required");
  if (!UUID.test(v)) bad("Idempotency-Key must be a lowercase UUID");
  return v;
}

/** Parse a JSON request body that is already within the size limit. */
export function parseJson(raw: Buffer): unknown {
  if (raw.length > MAX_BODY_BYTES) throw new ApiError("body_too_large", `Body exceeds ${MAX_BODY_BYTES} bytes`);
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    bad("Body is not valid JSON");
  }
}

// ---- POST /wallet/check -------------------------------------------------------

export type WalletUtxo = { ref: string; addressHex: string; valueDigest: string };
export type WalletCheckBody = {
  networkId: number;
  magic?: number;
  changeHex: string;
  receiveHex: string;
  utxos: WalletUtxo[];
  collateralRefs: string[];
  cursor?: string;
  /**
   * Whether this page ends the snapshot. Omitted: a page with fewer than
   * MAX_UTXO_PAGE UTxOs is final. A full page must say `finalPage: true` to
   * end the snapshot (or the client sends one more, possibly empty, page).
   */
  finalPage?: boolean;
};

export function walletCheck(v: unknown): WalletCheckBody {
  const o = object(v, "body", ["networkId", "changeHex", "receiveHex", "utxos", "collateralRefs"], ["magic", "cursor", "finalPage"]);
  if (!Number.isInteger(o.networkId) || (o.networkId as number) < 0 || (o.networkId as number) > 15) {
    bad("body.networkId must be an integer 0..15");
  }
  if (o.magic !== undefined && (!Number.isInteger(o.magic) || (o.magic as number) < 0 || (o.magic as number) > 0xffffffff)) {
    bad("body.magic must be an unsigned 32-bit integer");
  }
  if (!Array.isArray(o.utxos)) bad("body.utxos must be an array");
  if (o.utxos.length > MAX_UTXO_PAGE) bad(`body.utxos has more than ${MAX_UTXO_PAGE} entries`);
  const utxos = o.utxos.map((u, i) => {
    const at = `body.utxos[${i}]`;
    const x = object(u, at, ["ref", "addressHex", "valueDigest"]);
    return { ref: ref(x.ref, `${at}.ref`), addressHex: nonEmptyHex(x.addressHex, `${at}.addressHex`), valueDigest: hash32(x.valueDigest, `${at}.valueDigest`) };
  });
  if (new Set(utxos.map((u) => u.ref)).size !== utxos.length) bad("body.utxos has duplicate refs");
  const out: WalletCheckBody = {
    networkId: o.networkId as number,
    changeHex: nonEmptyHex(o.changeHex, "body.changeHex"),
    receiveHex: nonEmptyHex(o.receiveHex, "body.receiveHex"),
    utxos,
    collateralRefs: refList(o.collateralRefs, "body.collateralRefs", MAX_UTXO_PAGE),
  };
  if (o.magic !== undefined) out.magic = o.magic as number;
  if (o.cursor !== undefined) out.cursor = opaqueId(o.cursor, "body.cursor");
  if (o.finalPage !== undefined) {
    if (typeof o.finalPage !== "boolean") bad("body.finalPage must be a boolean");
    out.finalPage = o.finalPage;
  }
  return out;
}

// ---- POST /wallet/positions ---------------------------------------------------

export type PositionsBody = { bindingId: string; cursor?: string; view?: "history" };

export function positions(v: unknown): PositionsBody {
  const o = object(v, "body", ["bindingId"], ["cursor", "view"]);
  const out: PositionsBody = { bindingId: opaqueId(o.bindingId, "body.bindingId") };
  if (o.cursor !== undefined) out.cursor = opaqueId(o.cursor, "body.cursor");
  if (o.view !== undefined) {
    if (o.view !== "history" || out.cursor) bad("Invalid wallet history request");
    out.view = "history";
  }
  return out;
}

// ---- POST /intents ------------------------------------------------------------

export type IntentParams =
  | { action: "create"; params: CreateParams }
  | { action: "order"; params: { drawId: string; qty: 1 } }
  | { action: "fill"; params: { drawId: string; orderRef: string } }
  | { action: "cancel"; params: { drawId: string; orderRef: string } }
  | { action: "contribute"; params: { drawId: string; nonceHex32: string } }
  | { action: "claim"; params: { drawId: string; receiptRef: string; unit: string } }
  | { action: "refund"; params: { drawId: string; receiptRef: string; unit: string } }
  | { action: "close"; params: { drawId: string; nodeRef: string } }
  | { action: "reclaim"; params: { drawId: string; potRef: string } }
  | { action: "burnLosing"; params: { drawId: string; receiptRef: string; unit: string } };

/**
 * A creator's draw terms. Amounts and times are decimal strings: price in
 * lovelace, close in POSIX milliseconds (a whole second), cap in tickets.
 * Bounds from the release preset and the live Settings are checked by the
 * service; only the encodings are checked here.
 */
export type CreateParams = { presetId: string; creatorSeedRef: string; priceLovelace: string; closeMs: string; maxIssued?: string };

export type UserAction = IntentParams["action"];
export const USER_ACTIONS: readonly UserAction[] = [
  "create", "order", "fill", "cancel", "contribute", "claim", "refund", "close", "reclaim", "burnLosing",
];

export type IntentBody = IntentParams & {
  deploymentId: string;
  bindingId: string;
  expectedRefs: string[];
  maxFeeLovelace: string;
};

function intentParams(action: unknown, p: unknown): IntentParams {
  switch (action) {
    case "create": {
      const o = object(p, "params", ["presetId", "creatorSeedRef", "priceLovelace", "closeMs"], ["maxIssued"]);
      const params: CreateParams = {
        presetId: opaqueId(o.presetId, "params.presetId"),
        creatorSeedRef: ref(o.creatorSeedRef, "params.creatorSeedRef"),
        priceLovelace: str(o.priceLovelace, "params.priceLovelace", /^[1-9]\d{0,19}$/, "a whole number of lovelace from 1"),
        closeMs: str(o.closeMs, "params.closeMs", /^[1-9]\d{0,15}$/, "a POSIX time in milliseconds"),
      };
      if (BigInt(params.closeMs) % 1000n !== 0n) bad("params.closeMs must be a whole second");
      // Optional creator cap, bounded by the receipt encoding: 3-byte
      // zero-based indexes, so at most 2^24 tickets. Omitted = 2^24.
      if (o.maxIssued !== undefined) {
        const m = str(o.maxIssued, "params.maxIssued", /^[1-9]\d{0,7}$/, "a whole number of tickets from 1");
        if (BigInt(m) > MAX_TICKETS) bad(`params.maxIssued must be at most ${MAX_TICKETS}`);
        params.maxIssued = m;
      }
      return { action, params };
    }
    case "order": {
      const o = object(p, "params", ["drawId", "qty"]);
      if (o.qty !== 1) bad("params.qty must be exactly 1");
      return { action, params: { drawId: drawId(o.drawId, "params.drawId"), qty: 1 } };
    }
    case "fill":
    case "cancel": {
      const o = object(p, "params", ["drawId", "orderRef"]);
      return { action, params: { drawId: drawId(o.drawId, "params.drawId"), orderRef: ref(o.orderRef, "params.orderRef") } };
    }
    case "contribute": {
      const o = object(p, "params", ["drawId", "nonceHex32"]);
      return { action, params: { drawId: drawId(o.drawId, "params.drawId"), nonceHex32: hash32(o.nonceHex32, "params.nonceHex32") } };
    }
    case "claim":
    case "refund":
    case "burnLosing": {
      const o = object(p, "params", ["drawId", "receiptRef", "unit"]);
      return {
        action,
        params: { drawId: drawId(o.drawId, "params.drawId"), receiptRef: ref(o.receiptRef, "params.receiptRef"), unit: unit(o.unit, "params.unit") },
      };
    }
    case "close": {
      const o = object(p, "params", ["drawId", "nodeRef"]);
      return { action, params: { drawId: drawId(o.drawId, "params.drawId"), nodeRef: ref(o.nodeRef, "params.nodeRef") } };
    }
    case "reclaim": {
      const o = object(p, "params", ["drawId", "potRef"]);
      return { action, params: { drawId: drawId(o.drawId, "params.drawId"), potRef: ref(o.potRef, "params.potRef") } };
    }
    default:
      bad(`action must be one of ${USER_ACTIONS.join(", ")}`);
  }
}

export function intent(v: unknown): IntentBody {
  const o = object(v, "body", ["deploymentId", "bindingId", "action", "params", "expectedRefs", "maxFeeLovelace"]);
  const ap = intentParams(o.action, o.params);
  return {
    ...ap,
    deploymentId: opaqueId(o.deploymentId, "body.deploymentId"),
    bindingId: opaqueId(o.bindingId, "body.bindingId"),
    expectedRefs: refList(o.expectedRefs, "body.expectedRefs", 16),
    maxFeeLovelace: decimal(o.maxFeeLovelace, "body.maxFeeLovelace"),
  } as IntentBody;
}

// ---- POST /intents/:id/witness ------------------------------------------------

export type WitnessBody = { bodyHash: string; witnessSetCbor: string };

export function witness(v: unknown): WitnessBody {
  const o = object(v, "body", ["bodyHash", "witnessSetCbor"]);
  return { bodyHash: hash32(o.bodyHash, "body.bodyHash"), witnessSetCbor: nonEmptyHex(o.witnessSetCbor, "body.witnessSetCbor") };
}

// ---- POST /jobs ---------------------------------------------------------------

export type JobBody = { deploymentId: string; drawId: string; task: "advance"; expectedRef: string };

export function job(v: unknown): JobBody {
  const o = object(v, "body", ["deploymentId", "drawId", "task", "expectedRef"]);
  if (o.task !== "advance") bad('body.task must be "advance"');
  return {
    deploymentId: opaqueId(o.deploymentId, "body.deploymentId"),
    drawId: drawId(o.drawId, "body.drawId"),
    task: "advance",
    expectedRef: ref(o.expectedRef, "body.expectedRef"),
  };
}

// ---- GET /draws query -----------------------------------------------------------

// Frozen in spec/seal-draw-api-v1.md (Draw.phase).
export const DRAW_PHASES = ["sale", "seal", "verifying", "settled", "claimable", "claimed", "refund", "closed"] as const;
export type DrawPhase = (typeof DRAW_PHASES)[number];
export type DrawsQuery = { phase?: DrawPhase; cursor?: string; limit: number; deploymentId?: string };

export function drawsQuery(q: URLSearchParams): DrawsQuery {
  const allowed = new Set(["phase", "cursor", "limit", "deploymentId"]);
  for (const k of q.keys()) {
    if (!allowed.has(k)) throw new ApiError("unknown_field", `query: unknown parameter "${k}"`);
    if (q.getAll(k).length > 1) bad(`query: "${k}" given more than once`);
  }
  const out: DrawsQuery = { limit: MAX_DRAW_PAGE };
  const phase = q.get("phase");
  if (phase !== null && phase !== "") {
    if (!(DRAW_PHASES as readonly string[]).includes(phase)) bad(`phase must be one of ${DRAW_PHASES.join(", ")}`);
    out.phase = phase as DrawPhase;
  }
  const cursor = q.get("cursor");
  if (cursor !== null && cursor !== "") out.cursor = opaqueId(cursor, "cursor");
  const limit = q.get("limit");
  if (limit !== null) {
    if (!/^[1-9]\d?$/.test(limit) || Number(limit) > MAX_DRAW_PAGE) bad(`limit must be 1..${MAX_DRAW_PAGE}`);
    out.limit = Number(limit);
  }
  const dep = q.get("deploymentId");
  if (dep !== null) out.deploymentId = opaqueId(dep, "deploymentId");
  return out;
}

/** Path IDs (intent, job) are opaque; a draw ID is 48 lowercase hex; a tx hash is 64 lowercase hex. */
export function pathId(v: string): string {
  if (!OPAQUE_ID.test(v)) throw new ApiError("not_found", "Unknown identifier");
  return v;
}
export function pathDrawId(v: string): string {
  if (!DRAW_ID.test(v)) throw new ApiError("not_found", "Unknown draw");
  return v;
}
export function pathTxHash(v: string): string {
  if (!HASH32.test(v)) bad("Transaction hash must be 64 lowercase hex");
  return v;
}
