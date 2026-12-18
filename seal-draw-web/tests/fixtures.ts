import {
  Cbor,
  CborArray,
  CborBytes,
  CborMap,
  CborSimple,
  CborTag,
  CborUInt,
  type CborObj,
} from "@harmoniclabs/cbor";
import { bytes, decodeOutput, hash, hex, readUtxo } from "../src/cardano";
import type { Context, Deployment, Draw, Intent, Preset, Terms, Tx } from "../src/contract";
import { manifestDigest, slotTime } from "../src/review";
import { NETWORK } from "../src/network";
const b = (h: string) => new CborBytes(bytes(h));
const u = (n: number | bigint | string) => new CborUInt(BigInt(n));
const seq = (...xs: CborObj[]) => new CborArray(xs);
const c = (...xs: CborObj[]) => new CborTag(121n, seq(...xs));
const map = (...pairs: [number, CborObj][]) => new CborMap(pairs.map(([k, v]) => ({ k: u(k), v })));
const encode = (obj: CborObj) => Cbor.encode(obj).toBuffer();
export const codec = { b, u, seq, c, map, encode };
export const fundingTx = "12".repeat(32);
const ref = seq(b(fundingTx), u(0));
export const account = "60" + "43".repeat(28);
export const other = "60" + "89".repeat(28);
export const funding = hex(encode(seq(ref, seq(b(account), u(100000000)))));
export const available = readUtxo(funding);
export const baseRef = "aa".repeat(32) + "#0";
export const sampleId = "7c2b" + "09".repeat(22);
/** The V3 release preset, as the service serves it. */
export const preset: Preset = {
  id: "3",
  receiptAda: "3000000",
  seed: "3000000",
  potReserve: "8000000",
  rootReserve: "3000000",
  verifyReserve: "12000000",
  minPrice: "7000000",
  maxPrice: "100000000000",
  sealSeconds: 600,
  refundSeconds: 604800,
  rate: 2600000,
  minSaleSeconds: 600,
  maxSaleSeconds: 2592000,
  capacity: 16777216,
};
/** A sample draw's terms: 10 ADA tickets, capped at 100. */
export const terms: Terms = { ...preset, price: "10000000", capacity: 100, iterations: 1560000000 };
const policy = "13".repeat(28);
export const reserve = hex(encode(seq(seq(b("ab".repeat(32)), u(1)), seq(b(account), u(5000000)))));
export function held(drawId: string, number: number) {
  const name = drawId + "0001" + (number - 1).toString(16).padStart(6, "0") + "000001";
  const quantity = new CborMap([{ k: b(name), v: u(1) }]);
  const tokens = new CborMap([{ k: b(policy), v: quantity }]);
  const input = seq(b(hash(bytes(name))), u(1));
  const encoded = hex(encode(seq(input, seq(b(account), seq(u(3000000), tokens)))));
  return { encoded, unit: policy + name, ref: readUtxo(encoded).ref, drawId, number };
}
export const manifest = {
  id: "sealdraw-preprod-" + "45".repeat(8),
  network: "preprod",
  policy,
  scriptHex: "70" + policy,
  factoryHex: "70" + "45".repeat(28),
  factoryUnit: "45".repeat(28) + hex(new TextEncoder().encode("SEALDRAW/v3/factory")),
  verifierHash: "46".repeat(28),
  scriptRefs: ["30".repeat(32) + "#0", "31".repeat(32) + "#0"],
  preset,
};
const capabilities: Deployment["capabilities"] = [
  "create",
  "order",
  "fill",
  "cancel",
  "claim",
  "refund",
  "contribute",
  "close",
  "reclaim",
  "burnLosing",
];
/** The served deployment without a computed digest (for digest comparisons). */
export function deployment(): Deployment {
  return {
    ...manifest,
    manifestDigest: "",
    factoryRef: "07".repeat(32) + "#0",
    settingsRef: "08".repeat(32) + "#0",
    settings: { paused: false, minPrice: "7000000", minSaleSeconds: 600, maxSaleSeconds: 2592000 },
    capabilities,
  };
}
const toIso = (slot: bigint) => new Date(slotTime(slot)).toISOString();
export function currentSlot() {
  return BigInt(Math.floor(Date.now() / 1000)) - NETWORK.slotOffset;
}
export async function context(): Promise<Context & { deployment: Deployment }> {
  const slot = currentSlot();
  return {
    csrfToken: "local-session",
    identity: {
      ok: true,
      network: "preprod",
      magic: 1,
      systemStart: 1654041600,
      pinnedBlock: "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8",
    },
    tip: { slot: String(slot), hash: "11".repeat(32), observedAt: new Date().toISOString() },
    service: { fresh: true, writeMode: "open", workerStatus: "online" },
    deployment: { ...deployment(), manifestDigest: await manifestDigest(manifest) },
  };
}
export function sample(ctx: Context, phase: Draw["phase"] = "sale", id = sampleId, issued = 3): Draw {
  const close =
    BigInt(ctx.tip.slot) +
    (phase === "sale" ? 730n : phase === "seal" ? -15n : phase === "refund" ? -23000n : -1300n);
  return {
    id,
    deploymentId: ctx.deployment!.id,
    terms,
    issued,
    phase,
    splits: 0,
    shards: 1,
    prizeLovelace: String(Number(terms.seed) + issued * Number(terms.price)),
    stateRef: baseRef,
    nodeRef: "bb".repeat(32) + "#1",
    closeSlot: String(close),
    sealEnd: String(close + 600n),
    refundAt: String(close + 600n + 604800n),
    closeTime: toIso(close),
    sealEndTime: toIso(close + 600n),
    refundTime: toIso(close + 600n + 604800n),
    contributions: [],
    verification: {
      stage: phase === "verifying" ? "Checking proof" : "",
      checkpoints: phase === "verifying" ? 4 : 0,
    },
    admissibleActions: phase === "sale" ? ["order"] : phase === "seal" ? ["contribute"] : [],
    tip: ctx.tip,
  };
}
export function orderQuote(
  ctx: Context,
  opts: { recipient?: string; fee?: number; expires?: number; id?: string; withdraw?: boolean } = {},
): Intent {
  const owner = c(c(b(account.slice(2))), new CborTag(122n, seq()));
  const holder = c(c(b((opts.recipient ?? account).slice(2))), new CborTag(122n, seq()));
  const datum = c(b(opts.id ?? sampleId), owner, holder);
  const fee = opts.fee ?? 176921;
  const start = BigInt(ctx.tip.slot);
  const end = start + BigInt(opts.expires ?? 180);
  const locked = map(
    [0, b(manifest.scriptHex)],
    [1, u(13000000)],
    [2, seq(u(1), new CborTag(24n, new CborBytes(encode(datum))))],
  );
  const change = seq(b(account), u(87000000 - fee));
  const body = map([0, seq(ref)], [1, seq(locked, change)], [2, u(fee)], [3, u(end)], [8, u(start)]);
  if (opts.withdraw) body.map.push({ k: u(5), v: map() });
  const unsignedTxCbor = hex(encode(seq(body, map(), CborSimple.true, CborSimple.null)));
  return {
    id: "order-preview",
    action: "order",
    inputs: [available.ref],
    bodyHash: hash(encode(body)),
    unsignedTxCbor,
    requiredSigners: [],
    outputs: [decodeOutput(locked).output, decodeOutput(change).output],
    expectedEffects: { drawId: sampleId, description: "Order" },
    feeLovelace: String(fee),
    totalCollateral: "0",
    collateralReturn: null,
    walletNet: String(-13000000 - fee),
    validFrom: String(start),
    validUntil: String(end),
    expiresAt: toIso(end),
    tip: ctx.tip,
    manifestDigest: ctx.deployment!.manifestDigest,
  };
}
export function observed(quote: Intent): Tx {
  return {
    txHash: quote.bodyHash,
    drawId: sampleId,
    action: "order",
    status: "confirmed",
    validUntil: quote.validUntil,
    inclusion: { blockHash: "15".repeat(32), slot: quote.validFrom, depth: 3 },
    validContract: true,
    effects: "verified",
    recovery: "complete",
    lastCheckedAt: new Date().toISOString(),
  };
}
