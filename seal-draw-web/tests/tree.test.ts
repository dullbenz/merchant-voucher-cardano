// The review of shard-tree actions: a fill on a child shard, the claim that
// reads the path to the winning shard, the refund of the ticket that split a
// shard, the count and a batched close. Each quote is hand-built CBOR, as the
// service would return it; the review must accept exactly these effects.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CborMap, CborNegInt, CborTag, CborBytes, CborSimple, type CborObj } from "@harmoniclabs/cbor";
import { bytes, decodeOutput, hash, hex, readUtxo, type Input } from "../src/cardano";
import type { Draw, Intent, Request } from "../src/contract";
import { inspect, manifestDigest, slotTime } from "../src/review";
import { account, available, codec, context, other, reserve, sample } from "./fixtures";

const { b, c, seq, u, map, encode } = codec;
const ctx = await context();
const d = ctx.deployment;
d.manifestDigest = await manifestDigest(d);
const reserved = readUtxo(reserve);
const lower = BigInt(ctx.tip.slot),
  upper = lower + 120n;
const id = "7c2b" + "09".repeat(22);
const be = (n: number, w: number) => n.toString(16).padStart(w * 2, "0");
const nodeName = (h: number) => id + be(h, 2);
const receiptName = (h: number, i: number) => id + be(h, 2) + be(i, 3) + "000001";
const none = new CborTag(122n, seq());
const some = (x: CborObj) => c(x);
const ref = (s: string) => {
  const [tx, i] = s.split("#");
  return seq(b(tx), u(i));
};
const refOf = (n: number) => n.toString(16).padStart(64, "0") + "#0";
const lock = (amount: number, unit: string, data: CborObj) =>
  map(
    [0, b(d.scriptHex)],
    [1, seq(u(amount), new CborMap([{ k: b(d.policy), v: new CborMap([{ k: b(unit), v: u(1) }]) }]))],
    [2, seq(u(1), new CborTag(24n, new CborBytes(encode(data))))],
  );
const pay = (address: string, amount: number) => seq(b(address), u(amount));
/** A shard's datum: Node { terms, h, sold, refunded, held, acc, contributions, funder, split, frozen }. */
const shard = (h: number, o: { sold?: number; refunded?: number; held?: number; split?: number | null } = {}) =>
  c(
    c(b(id)),
    u(h),
    u(o.sold ?? 1),
    u(o.refunded ?? 0),
    u(o.held ?? 0),
    b("aa".repeat(32)),
    u(0),
    h > 1 ? some(c(c(b(other.slice(2))), none)) : none,
    o.split == null ? none : some(u(o.split)),
    none,
  );
const potDatum = (nodes: number | null, closed: number) => c(c(b(id)), c(), nodes == null ? none : some(u(nodes)), u(closed));
/** A receipt held in the wallet. */
function receipt(h: number, i: number): Input & { unit: string } {
  const name = receiptName(h, i);
  const tokens = new CborMap([{ k: b(d.policy), v: new CborMap([{ k: b(name), v: u(1) }]) }]);
  const encoded = hex(encode(seq(seq(b(hash(bytes(name))), u(1)), seq(b(account), seq(u(3000000), tokens)))));
  return { ...readUtxo(encoded), unit: d.policy + name };
}
/** A draw whose refunds are open at the tip. */
function refunding(): Draw {
  const close = lower - 610_000n;
  const s = sample(ctx, "refund", id);
  const iso = (slot: bigint) => new Date(slotTime(slot)).toISOString();
  return {
    ...s,
    terms: { ...s.terms, capacity: 16777216 },
    splits: 1,
    shards: 3,
    prizeLovelace: String(BigInt(s.terms.seed) + 3n * BigInt(s.terms.price) - 1_000_000n),
    closeSlot: String(close),
    sealEnd: String(close + 600n),
    refundAt: String(close + 600n + 604800n),
    closeTime: iso(close),
    sealEndTime: iso(close + 600n),
    refundTime: iso(close + 600n + 604800n),
  };
}

type Build = {
  walletIns: Input[];
  spends: string[];
  reads: string[];
  outs: CborObj[];
  burn?: string[];
  mint?: string[];
  change: number;
  signers?: string[];
};
const FEE = 1_000_000;
function quote(req: Request, o: Build): Intent {
  const fromWallet = o.walletIns.reduce((s, i) => s + Number(i.lovelace), 0);
  const outs = [...o.outs, pay(account, fromWallet + o.change - FEE)];
  const inputs = [...o.walletIns.map((i) => i.ref), ...o.spends];
  const body = map(
    [0, seq(...inputs.map(ref))],
    [1, seq(...outs)],
    [2, u(FEE)],
    [3, u(upper)],
    [8, u(lower)],
    [11, b("99".repeat(32))],
    [13, seq(ref(reserved.ref))],
    [17, u(5000000)],
    [18, seq(...o.reads.map(ref))],
  );
  const signers = o.signers ?? [account.slice(2)];
  if (signers.length) body.map.push({ k: u(14), v: seq(...signers.map(b)) });
  const mint = [...(o.mint ?? []).map((n) => ({ k: b(n), v: u(1) })), ...(o.burn ?? []).map((n) => ({ k: b(n), v: new CborNegInt(-1) }))];
  if (mint.length) body.map.push({ k: u(9), v: new CborMap([{ k: b(d.policy), v: new CborMap(mint) }]) });
  const ex = seq(u(1000000), u(2000000));
  const wit = map([5, new CborMap([{ k: seq(u(0), u(0)), v: seq(c(), ex) }])]);
  return {
    id: "tree",
    action: req.action,
    manifestDigest: d.manifestDigest,
    inputs,
    outputs: outs.map((x) => decodeOutput(x).output),
    requiredSigners: signers,
    unsignedTxCbor: hex(encode(seq(body, wit, CborSimple.true, CborSimple.null))),
    bodyHash: hash(encode(body)),
    expectedEffects: { drawId: id, description: "local" },
    walletNet: String(o.change - FEE),
    feeLovelace: String(FEE),
    collateralReturn: null,
    totalCollateral: "5000000",
    tip: ctx.tip,
    validFrom: String(lower),
    validUntil: String(upper),
    expiresAt: new Date(slotTime(upper)).toISOString(),
  };
}

const walletOf = (...extra: Input[]) => ({
  key: "local",
  changeHex: account,
  receiveHex: account,
  inputs: [available, reserved, ...extra],
  collateralRefs: [reserved.ref],
});

test("refund: the ticket that split its shard gets its price less 7 ADA; any other ticket its price", () => {
  const draw = refunding();
  const price = Number(draw.terms.price);
  for (const [h, i, split, due] of [
    [1, 0, 0, price - 7_000_000],
    [1, 1, 0, price],
    [3, 0, null, price],
  ] as const) {
    const r = receipt(h, i);
    const req: Request = {
      deploymentId: d.id,
      action: "refund",
      draw,
      params: { drawId: id, receiptRef: r.ref, unit: r.unit },
      expectedRefs: [draw.stateRef, r.ref],
      shardRef: refOf(70 + h),
    };
    const build = (amount: number, splitAt: number | null = split) =>
      quote(req, {
        walletIns: [available, r],
        spends: [refOf(70 + h)],
        reads: [d.scriptRefs[0], draw.stateRef],
        outs: [lock(3_000_000 + price, nodeName(h), shard(h, { sold: 2, refunded: 1, held: price, split: splitAt }))],
        burn: [receiptName(h, i)],
        change: amount,
      });
    assert.equal(inspect(ctx, walletOf(r), req, build(due)).walletNet, String(due - FEE), `${h}/${i}`);
    assert.throws(() => inspect(ctx, walletOf(r), req, build(price + (due === price ? -7_000_000 : 0))), `${h}/${i} wrong amount`);
    // The shard's own datum decides: a claimed split on another ticket does not shorten this one.
    if (split === 0 && i === 0) assert.throws(() => inspect(ctx, walletOf(r), req, build(due, 5)));
    // The successor must be the receipt's own shard.
    const wrongShard = quote(req, {
      walletIns: [available, r],
      spends: [refOf(70 + h)],
      reads: [d.scriptRefs[0], draw.stateRef],
      outs: [lock(3_000_000 + price, nodeName(h === 1 ? 2 : 1), shard(h === 1 ? 2 : 1, { split }))],
      burn: [receiptName(h, i)],
      change: due,
    });
    assert.throws(() => inspect(ctx, walletOf(r), req, wrongShard));
  }
});

test("claim: the receipt at the winning draw-wide position, the path read, the seed paid", () => {
  const draw: Draw = { ...refunding(), phase: "claimable", winner: 2, issued: 3 };
  const r = receipt(2, 0);
  const req = (ticket: number): Request => ({
    deploymentId: d.id,
    action: "claim",
    draw,
    params: { drawId: id, receiptRef: r.ref, unit: r.unit },
    expectedRefs: [draw.stateRef, r.ref],
    ticket,
  });
  const build = (reads: string[], change = 3_000_000) =>
    quote(req(2), {
      walletIns: [available, r],
      spends: [draw.stateRef],
      reads: [d.scriptRefs[0], ...reads],
      outs: [lock(8_000_000, id, potDatum(3, 0))],
      burn: [receiptName(2, 0)],
      change,
    });
  const path = [refOf(71), refOf(72)];
  assert.equal(inspect(ctx, walletOf(r), req(2), build(path)).walletNet, String(3_000_000 - FEE));
  assert.throws(() => inspect(ctx, walletOf(r), req(1), build(path)), "another position");
  assert.throws(() => inspect(ctx, walletOf(r), req(2), build([])), "no path");
  assert.throws(() => inspect(ctx, walletOf(r), req(2), build(Array.from({ length: 11 }, (_, k) => refOf(80 + k)))), "too long");
  assert.throws(() => inspect(ctx, walletOf(r), req(2), build(path, 33_000_000)), "the whole prize at once");
});

test("close: the count pays nothing; a batch returns split deposits to their buyer and node 1's to this wallet", () => {
  const draw = refunding();
  const req: Request = {
    deploymentId: d.id,
    action: "close",
    draw,
    params: { drawId: id, potRef: draw.stateRef },
    expectedRefs: [draw.stateRef, draw.nodeRef!],
  };
  const count = quote(req, {
    walletIns: [available],
    spends: [draw.stateRef],
    reads: [d.scriptRefs[0], draw.nodeRef!],
    outs: [lock(11_000_000, id, potDatum(3, 0))],
    change: 0,
  });
  assert.equal(inspect(ctx, walletOf(), req, count).walletNet, String(-FEE));
  const batch = (outs: CborObj[], change: number, burn = [nodeName(1), nodeName(2), nodeName(3)]) =>
    quote(req, {
      walletIns: [available],
      spends: [draw.stateRef, refOf(71), refOf(72), refOf(73)],
      reads: [d.scriptRefs[0]],
      outs: [lock(11_000_000, id, potDatum(3, 3)), ...outs],
      burn,
      change,
    });
  const toFunder = [pay(other, 3_000_000), pay(other, 3_000_000)];
  assert.equal(inspect(ctx, walletOf(), req, batch(toFunder, 3_000_000)).walletNet, String(3_000_000 - FEE));
  assert.throws(() => inspect(ctx, walletOf(), req, batch([pay(other, 4_000_000), pay(other, 3_000_000)], 2_000_000)), "a deposit is 3 ADA");
  assert.throws(() => inspect(ctx, walletOf(), req, batch(toFunder, 9_000_000)), "this wallet takes the funders' deposits");
  assert.throws(() => inspect(ctx, walletOf(), req, batch([...toFunder, pay(other, 3_000_000)], 0)), "more payouts than closed shards");
  assert.throws(() => inspect(ctx, walletOf(), req, batch(toFunder, 3_000_000, [nodeName(1), nodeName(2), id])), "the pot is not a shard");
});

test("fill: a participant's fill on a child shard mints its next receipt and never splits", () => {
  const draw = sample(ctx, "sale", id);
  const price = Number(draw.terms.price);
  const orderRef = refOf(90);
  const req: Request = {
    deploymentId: d.id,
    action: "fill",
    draw,
    params: { drawId: id, orderRef },
    expectedRefs: [draw.stateRef, draw.nodeRef!, orderRef],
    holderHex: account,
  };
  const build = (h: number, mint: string[], shardOut = h) =>
    quote(req, {
      walletIns: [available],
      spends: [orderRef, refOf(70 + h)],
      reads: [d.scriptRefs[0]],
      outs: [lock(3_000_000 + price, nodeName(shardOut), shard(shardOut, { sold: 2, held: price })), seq(b(account), seq(u(3_000_000), new CborMap([{ k: b(d.policy), v: new CborMap([{ k: b(receiptName(h, 1)), v: u(1) }]) }])))],
      mint,
      change: 0,
    });
  // The receipt output joins the wallet: its 3 ADA is the change.
  const ok = build(3, [receiptName(3, 1)]);
  const fixed = { ...ok, walletNet: String(3_000_000 - FEE) };
  assert.equal(inspect(ctx, walletOf(), req, fixed).walletNet, String(3_000_000 - FEE));
  assert.throws(() => inspect(ctx, walletOf(), req, { ...build(3, [receiptName(3, 1)], 2), walletNet: String(3_000_000 - FEE) }), "another shard's successor");
  assert.throws(() => inspect(ctx, walletOf(), req, { ...build(3, [receiptName(3, 1), nodeName(6), nodeName(7)]), walletNet: String(3_000_000 - FEE) }), "a split");
});
