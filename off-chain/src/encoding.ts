import {
  deserializeAddress,
  deserializeDatum,
  serializeAddressObj,
} from "@meshsdk/core";
import { blake2b } from "@meshsdk/core-cst";

// Encodings shared with the validator (spec/lottery.md, "Assets", "Datums",
// "Redeemer", "Canonical transcript"): token names, identities, accumulators,
// the transcript root, and the Plutus data of every datum and redeemer. The
// fixed-width fields and hashes are checked against spec/vectors/hashes.json
// (src/encoding.test.ts), the same vectors the Aiken tests use. No Node-only
// dependencies.

// ---------- Bytes ----------

/** `n` as a `width`-byte big-endian unsigned integer, in hex. Throws if it does not fit. */
export function be(n: number | bigint, width: number): string {
  const v = BigInt(n);
  if (v < 0n || v >= 1n << BigInt(8 * width)) {
    throw new RangeError(`${n} does not fit in ${width} byte(s)`);
  }
  return v.toString(16).padStart(2 * width, "0");
}

const asciiHex = (s: string) =>
  Array.from(s, (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");

export function blake2b256(hex: string): string {
  return blake2b.hash(hex, 32);
}

const SHARD_TAG = asciiHex("LOTBILL/v1/shard");
const TRANSCRIPT_TAG = asciiHex("LOTBILL/v1/transcript");

/** An output reference. */
export type OutRef = { txHash: string; outputIndex: number };

// ---------- Identities and names ----------

/** First 24 bytes of blake2b_256(seed_tx_id ‖ be4(seed_output_index)). */
export function drawIdOf(seed: OutRef): string {
  return blake2b256(seed.txHash + be(seed.outputIndex, 4)).slice(0, 48);
}

/** Shard token name: draw_id ‖ be1(index). */
export function shardName(drawId: string, index: number): string {
  return drawId + be(index, 1);
}

/** Receipt token name: draw_id ‖ be1(index) ‖ be4(start) ‖ be3(qty). */
export function receiptName(drawId: string, index: number, start: number, qty: number): string {
  return drawId + be(index, 1) + be(start, 4) + be(qty, 3);
}

export type ReceiptId = { drawId: string; index: number; start: number; qty: number };

/** Parse a 32-byte receipt name; null for any other length. */
export function parseReceiptName(name: string): ReceiptId | null {
  if (!/^[0-9a-f]{64}$/.test(name)) return null;
  return {
    drawId: name.slice(0, 48),
    index: parseInt(name.slice(48, 50), 16),
    start: parseInt(name.slice(50, 58), 16),
    qty: parseInt(name.slice(58, 64), 16),
  };
}

/** Initial accumulator of shard `index`. */
export function acc0(magic: number, policy: string, drawId: string, index: number): string {
  return blake2b256(SHARD_TAG + be(magic, 4) + policy + drawId + be(index, 1));
}

/** Accumulator after a fill: blake2b_256(acc ‖ receipt_name ‖ order_tx_id ‖ be4(order_index)). */
export function fillAcc(acc: string, receipt: string, order: OutRef): string {
  return blake2b256(acc + receipt + order.txHash + be(order.outputIndex, 4));
}

/** The canonical transcript root over the shards, in index order. */
export function transcriptRoot(
  magic: number,
  policy: string,
  drawId: string,
  shards: { index: number; acc: string; sold: number }[],
): string {
  const ordered = [...shards].sort((a, b) => a.index - b.index);
  let pre = TRANSCRIPT_TAG + be(magic, 4) + policy + drawId + be(ordered.length, 1);
  for (const s of ordered) pre += be(s.index, 1) + s.acc + be(s.sold, 4);
  return blake2b256(pre);
}

// ---------- Plutus data (Mesh "JSON" form) ----------

export type PlutusJson =
  | { constructor: number; fields: PlutusJson[] }
  | { int: number | bigint }
  | { bytes: string }
  | { list: PlutusJson[] }
  | { map: { k: PlutusJson; v: PlutusJson }[] };

const con = (constructor: number, fields: PlutusJson[]): PlutusJson => ({ constructor, fields });
const int = (n: number | bigint): PlutusJson => ({ int: typeof n === "bigint" ? n : BigInt(n) });
const bytes = (hex: string): PlutusJson => ({ bytes: hex });
const some = (x: PlutusJson) => con(0, [x]);
const none = () => con(1, []);

/**
 * A supported address (spec/lottery.md): a key payment credential with no
 * stake credential or an inline one. Throws for script payment credentials
 * and anything else.
 */
export function addressData(bech32: string): PlutusJson {
  const a = deserializeAddress(bech32);
  if (!a.pubKeyHash) throw new Error(`Unsupported address (no payment key): ${bech32}`);
  const stake = a.stakeCredentialHash
    ? some(con(0, [con(0, [bytes(a.stakeCredentialHash)])]))
    : a.stakeScriptCredentialHash
      ? some(con(0, [con(1, [bytes(a.stakeScriptCredentialHash)])]))
      : none();
  return con(0, [con(0, [bytes(a.pubKeyHash)]), stake]);
}

export function outRefData(r: OutRef): PlutusJson {
  return con(0, [bytes(r.txHash), int(r.outputIndex)]);
}

export type DrawTerms = {
  drawId: string;
  creator: string;
  k: number;
  ticketPrice: bigint;
  closeTime: number;
  seed: bigint;
  potDeposit: bigint;
  shardDeposit: bigint;
};

export function termsData(t: DrawTerms): PlutusJson {
  return con(0, [
    bytes(t.drawId),
    addressData(t.creator),
    int(t.k),
    int(t.ticketPrice),
    int(t.closeTime),
    int(t.seed),
    int(t.potDeposit),
    int(t.shardDeposit),
  ]);
}

export type Sealed = { root: string; total: number };
export type ShardState = { index: number; sold: number; refunded: number; acc: string };
export type OrderFields = {
  qty: number;
  maxFillerFee: bigint;
  receiptLovelace: bigint;
  owner: string;
  recipient: string;
};

export function potDatum(t: DrawTerms, sealed: Sealed | null): PlutusJson {
  return con(0, [
    termsData(t),
    sealed ? some(con(0, [bytes(sealed.root), int(sealed.total)])) : none(),
  ]);
}

export function shardDatum(t: DrawTerms, s: ShardState): PlutusJson {
  return con(1, [termsData(t), int(s.index), int(s.sold), int(s.refunded), bytes(s.acc)]);
}

export function orderDatum(t: DrawTerms, o: OrderFields): PlutusJson {
  return con(2, [
    termsData(t),
    int(o.qty),
    int(o.maxFillerFee),
    int(o.receiptLovelace),
    addressData(o.owner),
    addressData(o.recipient),
  ]);
}

/** The lovelace an order locks: qty × price + receipt_lovelace + max_filler_fee. */
export function orderFunding(t: DrawTerms, o: OrderFields): bigint {
  return BigInt(o.qty) * t.ticketPrice + o.receiptLovelace + o.maxFillerFee;
}

/** The lovelace a shard holds: deposit + price × (sold − refunded). */
export function shardLovelace(t: DrawTerms, s: ShardState): bigint {
  return t.shardDeposit + t.ticketPrice * BigInt(s.sold - s.refunded);
}

// ---------- Redeemer (the shared Action) ----------

export type Action =
  | { kind: "CreateDraw"; seedRef: OutRef; potIx: number; shardIxs: number[] }
  | { kind: "Fill"; orderRef: OutRef; shardRef: OutRef; shardIx: number; receiptIx: number }
  | { kind: "Cancel"; payoutIx: number }
  | { kind: "Seal"; potIx: number; shardRefs: OutRef[] }
  | { kind: "Refund"; receiptRef: OutRef; shardIx: number; payoutIx: number }
  | { kind: "ReclaimPot"; payoutIx: number }
  | { kind: "CloseShard"; payoutIx: number };

export function actionData(a: Action): PlutusJson {
  switch (a.kind) {
    case "CreateDraw":
      return con(0, [outRefData(a.seedRef), int(a.potIx), { list: a.shardIxs.map(int) }]);
    case "Fill":
      return con(1, [outRefData(a.orderRef), outRefData(a.shardRef), int(a.shardIx), int(a.receiptIx)]);
    case "Cancel":
      return con(2, [int(a.payoutIx)]);
    case "Seal":
      return con(3, [int(a.potIx), { list: a.shardRefs.map(outRefData) }]);
    case "Refund":
      return con(4, [outRefData(a.receiptRef), int(a.shardIx), int(a.payoutIx)]);
    case "ReclaimPot":
      return con(5, [int(a.payoutIx)]);
    case "CloseShard":
      return con(6, [int(a.payoutIx)]);
  }
}

// ---------- Decoding datums read from chain ----------

export type LotDatum =
  | { kind: "pot"; terms: DrawTerms; sealed: Sealed | null }
  | ({ kind: "shard"; terms: DrawTerms } & ShardState)
  | ({ kind: "order"; terms: DrawTerms } & OrderFields);

type Json = { constructor?: number | bigint; fields?: Json[]; int?: number | bigint; bytes?: string; list?: Json[] };

class DecodeError extends Error {}

function constrOf(j: Json | undefined, arity: number): Json[] {
  if (j === undefined || typeof j.constructor !== "number" && typeof j.constructor !== "bigint") {
    throw new DecodeError("expected a constructor");
  }
  const fields = j.fields ?? [];
  if (fields.length !== arity) throw new DecodeError("wrong arity");
  return fields;
}
const tag = (j: Json | undefined) => {
  const c = j?.constructor;
  if (typeof c !== "number" && typeof c !== "bigint") throw new DecodeError("expected a constructor");
  return Number(c);
};
const intOf = (j: Json | undefined) => {
  if (j?.int === undefined) throw new DecodeError("expected an integer");
  return BigInt(j.int);
};
const bytesOf = (j: Json | undefined) => {
  if (typeof j?.bytes !== "string") throw new DecodeError("expected bytes");
  return j.bytes;
};
const num = (j: Json | undefined) => {
  const v = intOf(j);
  if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new DecodeError("integer out of range");
  }
  return Number(v);
};

/** A Plutus address back to bech32; only the supported shapes decode. */
function addressOf(j: Json | undefined, networkId: number): string {
  const [pay, stake] = constrOf(j, 2);
  if (tag(pay) !== 0) throw new DecodeError("script payment credential");
  const pkh = bytesOf(constrOf(pay, 1)[0]);
  let stakeHash: string | undefined;
  let stakeIsScript = false;
  if (tag(stake) === 0) {
    const referenced = constrOf(stake, 1)[0];
    if (tag(referenced) !== 0) throw new DecodeError("pointer stake credential");
    const cred = constrOf(referenced, 1)[0];
    stakeIsScript = tag(cred) === 1;
    stakeHash = bytesOf(constrOf(cred, 1)[0]);
  }
  const obj = {
    constructor: 0,
    fields: [
      { constructor: 0, fields: [{ bytes: pkh }] },
      stakeHash === undefined
        ? { constructor: 1, fields: [] }
        : {
            constructor: 0,
            fields: [
              {
                constructor: 0,
                fields: [{ constructor: stakeIsScript ? 1 : 0, fields: [{ bytes: stakeHash }] }],
              },
            ],
          },
    ],
  };
  // Mesh's own converter, so the bech32 equals what a wallet reports.
  return serializeAddressObj(obj as never, networkId);
}

function termsOf(j: Json | undefined, networkId: number): DrawTerms {
  const f = constrOf(j, 8);
  if (tag(j) !== 0) throw new DecodeError("terms");
  return {
    drawId: bytesOf(f[0]),
    creator: addressOf(f[1], networkId),
    k: num(f[2]),
    ticketPrice: intOf(f[3]),
    closeTime: num(f[4]),
    seed: intOf(f[5]),
    potDeposit: intOf(f[6]),
    shardDeposit: intOf(f[7]),
  };
}

/**
 * Decode an inline datum (CBOR hex) at the script address, or null if it is
 * not a LotBill datum. A null result is also how the validator treats it: no
 * role, unspendable.
 */
export function decodeLotDatum(cbor: string, networkId: number): LotDatum | null {
  try {
    const j = deserializeDatum<Json>(cbor);
    switch (tag(j)) {
      case 0: {
        const [t, s] = constrOf(j, 2);
        let sealed: Sealed | null = null;
        if (tag(s) === 0) {
          const [root, total] = constrOf(constrOf(s, 1)[0], 2);
          sealed = { root: bytesOf(root), total: num(total) };
        }
        return { kind: "pot", terms: termsOf(t, networkId), sealed };
      }
      case 1: {
        const [t, index, sold, refunded, acc] = constrOf(j, 5);
        return {
          kind: "shard",
          terms: termsOf(t, networkId),
          index: num(index),
          sold: num(sold),
          refunded: num(refunded),
          acc: bytesOf(acc),
        };
      }
      case 2: {
        const [t, qty, fee, receipt, owner, recipient] = constrOf(j, 6);
        return {
          kind: "order",
          terms: termsOf(t, networkId),
          qty: num(qty),
          maxFillerFee: intOf(fee),
          receiptLovelace: intOf(receipt),
          owner: addressOf(owner, networkId),
          recipient: addressOf(recipient, networkId),
        };
      }
      default:
        return null;
    }
  } catch (e) {
    if (e instanceof DecodeError) return null;
    throw e;
  }
}

/** Field-for-field equality of two draw terms. */
export function sameTerms(a: DrawTerms, b: DrawTerms): boolean {
  return (
    a.drawId === b.drawId &&
    a.creator === b.creator &&
    a.k === b.k &&
    a.ticketPrice === b.ticketPrice &&
    a.closeTime === b.closeTime &&
    a.seed === b.seed &&
    a.potDeposit === b.potDeposit &&
    a.shardDeposit === b.shardDeposit
  );
}
