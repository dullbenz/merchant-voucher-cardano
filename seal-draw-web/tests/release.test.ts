import assert from "node:assert/strict";
import { test } from "node:test";
import { CborMap, CborTag, CborBytes, CborSimple, type CborObj } from "@harmoniclabs/cbor";
import { bytes, decodeOutput, hash, hex, readUtxo } from "../src/cardano";
import {
  allow,
  capInput,
  createBounds,
  MAX_TICKETS,
  onNetwork,
  priceInput,
  termsMatch,
  type Context,
  type Deployment,
  type Request,
  type Intent,
} from "../src/contract";
import { NETWORKS, paymentAddressPattern, slotTime as slotOn } from "../src/network";
import { inspect, manifestDigest, pinned, slotTime } from "../src/review";
import { closeFor } from "../src/draws";
import { account, available, codec, context, fundingTx, reserve, sample, terms as sampleTerms } from "./fixtures";

const { b, c, seq, u, map, encode } = codec;
const ctx = await context();
const d = ctx.deployment;
const factory = "45".repeat(28);
const domain = (s: string) => hex(new TextEncoder().encode("SEALDRAW/v3/" + s));
d.manifestDigest = await manifestDigest(d);
const reserved = readUtxo(reserve);
const wallet = {
  key: "local",
  changeHex: account,
  receiveHex: account,
  inputs: [available, reserved],
  collateralRefs: [reserved.ref],
};
const lower = BigInt(ctx.tip.slot),
  upper = lower + 120n;
const id = hash(bytes(domain("draw") + fundingTx + "00000000")).slice(0, 48);
const ref = (s: string) => {
  const [tx, i] = s.split("#");
  return seq(b(tx), u(i));
};
const multi = (policy: string, ...names: string[]) =>
  new CborMap([{ k: b(policy), v: new CborMap(names.map((n) => ({ k: b(n), v: u(1) }))) }]);
const lock = (amount: number, unit: string, data: CborObj, dep: Deployment = d) =>
  map(
    [0, b(dep.scriptHex)],
    [1, seq(u(amount), multi(dep.policy, unit))],
    [2, seq(u(1), new CborTag(24n, new CborBytes(encode(data))))],
  );
const nonce = "55".repeat(32);
const draw = sample(ctx, "seal", id);
// A one-hour sale that starts now, closing on a whole second.
const closeMs = slotTime(upper) + 3600_000;
const createReq = (extra: Record<string, string> = {}): Request => ({
  deploymentId: d.id,
  action: "create",
  params: { presetId: d.preset.id, creatorSeedRef: available.ref, priceLovelace: "10000000", closeMs: String(closeMs), ...extra },
  expectedRefs: [d.factoryRef, d.settingsRef!],
});
const create = createReq();
const contribute: Request = {
  deploymentId: d.id,
  action: "contribute",
  draw,
  params: { drawId: id, nonceHex32: nonce },
  expectedRefs: [draw.nodeRef!, draw.stateRef],
};

function quote(
  req: Request,
  opts: {
    nonce?: string;
    index?: number;
    settings?: string;
    acc?: string;
    cap?: number;
    price?: number;
    close?: number;
    seal?: number;
    refund?: number;
    iterations?: number;
    spendFactory?: boolean;
    factoryScript?: boolean;
    factoryOutput?: boolean;
    verifierRef?: boolean;
    presetId?: number;
    networkId?: number;
  } = {},
): Intent {
  const dep = d;
  const creating = req.action === "create";
  const inputs = creating
    ? [available.ref, ...(opts.spendFactory ? [dep.factoryRef] : [])]
    : [available.ref, draw.nodeRef!];
  const reads = [
    dep.scriptRefs[0],
    ...(opts.verifierRef ? [dep.scriptRefs[1]] : []),
    ...(creating ? [opts.settings ?? dep.settingsRef!, ...(opts.spendFactory ? [] : [dep.factoryRef])] : []),
  ];
  const close = opts.close ?? (creating ? closeMs : Date.parse(draw.closeTime));
  const none = new CborTag(122n, seq());
  const capacity = opts.cap ?? (creating ? MAX_TICKETS : sampleTerms.capacity);
  const sealEnd = close + (opts.seal ?? 600_000);
  const terms = c(
    b(id),
    c(c(b(account.slice(2))), none),
    ...[
      opts.presetId ?? 3,
      opts.price ?? 10000000,
      3000000,
      3000000,
      8000000,
      3000000,
      opts.iterations ?? 1560000000,
      capacity,
      close,
      sealEnd,
      sealEnd + (opts.refund ?? 604_800_000),
    ].map(u),
  );
  const seed = opts.acc ?? hash(bytes(domain("node0") + "00000001" + dep.policy + id + "0001"));
  // Node { terms, h, sold, refunded, held, acc, contributions, funder, split, frozen }.
  const node = lock(
    creating ? 3000000 : 33000000,
    id + "0001",
    c(terms, u(1), u(creating ? 0 : 3), u(0), u(creating ? 0 : 30000000), b(seed), u(creating ? 0 : 1), none, none, none),
  );
  const factoryOut = () =>
    map([0, b(dep.factoryHex)], [1, seq(u(2000000), multi(factory, domain("factory")))]);
  const outs: CborObj[] = creating
    ? [lock(11000000, id, c(terms, c(), none, u(0))), node, ...(opts.factoryOutput ? [factoryOut()] : [])]
    : [node];
  const net = creating ? -15000000 : -1000000;
  outs.push(seq(b(account), u(100000000 + net)));
  const body = map(
    [0, seq(...inputs.map(ref))],
    [1, seq(...outs)],
    [2, u(1000000)],
    [3, u(upper)],
    [8, u(lower)],
    [11, b("99".repeat(32))],
    [13, seq(ref(reserved.ref))],
    [17, u(5000000)],
    [18, seq(...reads.map(ref))],
  );
  if (opts.networkId !== undefined) body.map.push({ k: u(15), v: u(opts.networkId) });
  const requiredSigners = creating ? [account.slice(2)] : [];
  if (creating)
    body.map.push(
      { k: u(9), v: multi(dep.policy, id, id + "0001") },
      { k: u(14), v: seq(...requiredSigners.map(b)) },
    );
  const ex = seq(u(1000000), u(2000000));
  const red = creating ? c() : new CborTag(122n, seq(b(opts.nonce ?? nonce)));
  const redeemers = new CborMap([{ k: seq(u(0), u(opts.index ?? (creating ? 0 : 1))), v: seq(red, ex) }]);
  if (creating)
    redeemers.map.push({
      k: seq(u(1), u(0)),
      v: seq(c(terms, c(b(fundingTx), u(0)), c(b(dep.factoryRef.split("#")[0]), u(0))), ex),
    });
  const wit = map([5, redeemers]);
  if (creating && opts.factoryScript) wit.map.push({ k: u(7), v: new CborTag(258n, seq(b("420001"))) });
  return {
    id: "v3",
    action: req.action,
    manifestDigest: dep.manifestDigest,
    inputs,
    outputs: outs.map((o) => decodeOutput(o).output),
    requiredSigners,
    unsignedTxCbor: hex(encode(seq(body, wit, CborSimple.true, CborSimple.null))),
    bodyHash: hash(encode(body)),
    expectedEffects: { drawId: id, description: "local" },
    walletNet: String(net),
    feeLovelace: "1000000",
    collateralReturn: null,
    totalCollateral: "5000000",
    tip: ctx.tip,
    validFrom: String(lower),
    validUntil: String(upper),
    expiresAt: new Date(slotTime(upper)).toISOString(),
  };
}

test("the pinned V3 release: network, script headers, ID, factory name, two script refs and verifier", async () => {
  assert.ok(await pinned(d, d.manifestDigest));
  assert.ok(!(await pinned(d, undefined)));
  const bad: Partial<Deployment>[] = [
    { network: "mainnet" },
    { scriptHex: "71" + d.policy },
    { id: "seal-draw-preprod-" + d.factoryHex.slice(2, 18) },
    { factoryUnit: factory + hex(new TextEncoder().encode("SEALDRAW/v1/factory")) },
    { scriptRefs: [d.scriptRefs[0]] },
    { scriptRefs: [d.scriptRefs[0], d.scriptRefs[0]] },
    { verifierHash: "zz" },
    { preset: { ...d.preset, seed: "2000000" } },
    { preset: { ...d.preset, capacity: 8 } },
  ];
  for (const change of bad) {
    const x = { ...d, ...change } as Deployment;
    assert.ok(!(await pinned(x, await manifestDigest(x))), JSON.stringify(change));
  }
});

test("Create binds the creator's price, cap and close, Settings, the referenced factory and the initial node", () => {
  assert.ok(!allow({ ...ctx, deployment: { ...d, settingsRef: undefined } }, "create"));
  assert.equal(inspect(ctx, wallet, create, quote(create)).walletNet, "-15000000");
  const capped = createReq({ maxIssued: "12" });
  assert.equal(inspect(ctx, wallet, capped, quote(capped, { cap: 12 })).walletNet, "-15000000");
  const top = createReq({ maxIssued: String(MAX_TICKETS) });
  assert.equal(inspect(ctx, wallet, top, quote(top)).walletNet, "-15000000");
  const priced = createReq({ priceLovelace: "7000000" });
  assert.equal(inspect(ctx, wallet, priced, quote(priced, { price: 7000000 })).walletNet, "-15000000");
  for (const [req, bad] of [
    [create, { settings: available.ref }],
    [create, { acc: nonce }],
    [create, { price: 9000000 }],
    [create, { close: closeMs + 1000 }],
    [create, { seal: 180_000 }],
    [create, { refund: 86_400_000 }],
    [create, { seal: 0 }],
    [create, { iterations: 1600000000 }],
    [create, { presetId: 2 }],
    [create, { cap: 12 }],
    [capped, { cap: 13 }],
    [capped, {}],
    [create, { spendFactory: true }],
    [create, { factoryScript: true }],
    [create, { factoryOutput: true }],
    [create, { verifierRef: true }],
    [create, { networkId: 1 }],
    [createReq({ maxIssued: "0" }), { cap: 0 }],
    [createReq({ maxIssued: String(MAX_TICKETS + 1) }), { cap: MAX_TICKETS + 1 }],
  ] as const)
    assert.throws(() => inspect(ctx, wallet, req, quote(req, bad)), JSON.stringify(bad));
});

test("Create refuses a price or sale length outside the bounds, and a close that isn't a whole second", () => {
  const at = (closeAt: number) => createReq({ closeMs: String(closeAt) });
  const tooShort = slotTime(upper) + 599_000;
  const tooLong = slotTime(lower) + 2592000_000 + 1000;
  for (const closeAt of [tooShort, tooLong, closeMs + 1])
    assert.throws(() => inspect(ctx, wallet, at(closeAt), quote(at(closeAt), { close: closeAt })), String(closeAt));
  const shortest = slotTime(upper) + 600_000;
  // The shortest sale (12 minutes from the first valid moment) is longer than the 10-minute W: full window.
  assert.ok(inspect(ctx, wallet, at(shortest), quote(at(shortest), { close: shortest })));
  for (const bad of [{ close: shortest, seal: 0 }, { close: shortest, iterations: 1872000000 }])
    assert.throws(() => inspect(ctx, wallet, at(shortest), quote(at(shortest), bad)), JSON.stringify(bad));
  for (const price of ["6999999", "100000000001", "0", "5.5"]) {
    const req = createReq({ priceLovelace: price });
    assert.throws(() => inspect(ctx, wallet, req, quote(req, { price: Number(price) || 0 })), price);
  }
  // Live Settings narrow the bounds: a higher minimum price or a longer minimum sale.
  const narrowed: Context = {
    ...ctx,
    deployment: { ...d, settings: { paused: false, minPrice: "12000000", minSaleSeconds: 7200, maxSaleSeconds: 86400 } },
  };
  assert.throws(() => inspect(narrowed, wallet, create, quote(create)));
  assert.deepEqual(createBounds(narrowed.deployment!), {
    minPrice: 12000000n,
    maxPrice: 100000000000n,
    minSaleSeconds: 7200,
    maxSaleSeconds: 86400,
    paused: false,
  });
  // Paused or unread Settings stop new draws; other actions are unaffected.
  for (const settings of [undefined, { paused: true, minPrice: "7000000", minSaleSeconds: 600, maxSaleSeconds: 2592000 }]) {
    const x: Context = { ...ctx, deployment: { ...d, settings } };
    assert.ok(!allow(x, "create"));
    assert.ok(allow(x, "refund"));
  }
});

test("the create form computes a whole-second close with time to sign, within the longest sale", () => {
  const now = 1_800_000_000_123;
  const close = closeFor(now, 600, 2592000);
  assert.equal(close % 1000, 0);
  assert.ok(close - now >= 600_000 + 180_000, "room for a 3-minute signing window");
  assert.equal(closeFor(now, 2592000, 2592000), (Math.ceil(now / 1000) + 2592000 - 60) * 1000);
  assert.equal(priceInput("5"), "5000000");
  assert.equal(priceInput("0.000001"), "1");
  assert.equal(priceInput(" 12.5 "), "12500000");
  for (const bad of ["", "0", "1.0000001", "-1", "1e3", "abc", "01", "1,5"]) assert.equal(priceInput(bad), null, bad);
});

test("optional contribution must be the nonce on this node's spend redeemer, during the seal window", () => {
  assert.equal(inspect(ctx, wallet, contribute, quote(contribute)).walletNet, "-1000000");
  for (const bad of [{ nonce: "33".repeat(32) }, { index: 0 }, { verifierRef: true }])
    assert.throws(() => inspect(ctx, wallet, contribute, quote(contribute, bad)));
  // Deadlines: refunds open seven days after the seal window ends, not after the close.
  const wrong = { ...draw, refundAt: String(BigInt(draw.closeSlot) + 21600n) };
  assert.throws(() => inspect(ctx, wallet, { ...contribute, draw: wrong }, quote(contribute)));
});

test("draw terms: the release preset with the draw's own price in bounds and its own cap", () => {
  assert.ok(termsMatch(sampleTerms, d));
  assert.ok(termsMatch({ ...sampleTerms, capacity: MAX_TICKETS }, d));
  for (const bad of [
    { price: "6999999" },
    { price: "100000000001" },
    { price: "05" },
    { capacity: 0 },
    { capacity: MAX_TICKETS + 1 },
    { sealSeconds: 180 },
    { refundSeconds: 7200 },
    { seed: "1" },
  ])
    assert.ok(!termsMatch({ ...sampleTerms, ...bad }, d), JSON.stringify(bad));
});

test("the creator cap field accepts blank (no cap) or a whole number in 1 .. 2^24, nothing else", () => {
  assert.deepEqual(capInput(""), { ok: true });
  assert.deepEqual(capInput("   "), { ok: true });
  assert.deepEqual(capInput("12"), { ok: true, maxIssued: "12" });
  assert.deepEqual(capInput(" 9 "), { ok: true, maxIssued: "9" });
  assert.deepEqual(capInput(String(MAX_TICKETS)), { ok: true, maxIssued: "16777216" });
  for (const bad of ["0", "012", "-1", "1.5", "1e3", "16777217", "99999999", "123456789", "eight", "0x10", "1 000"])
    assert.deepEqual(capInput(bad), { ok: false }, bad);
});

test("the network is a build setting: the service must report this network and its identity", () => {
  assert.ok(onNetwork(ctx));
  assert.ok(!onNetwork({ ...ctx, identity: { ...ctx.identity, network: "mainnet" } }));
  assert.ok(!onNetwork({ ...ctx, identity: { ...ctx.identity, magic: 764824073 } }));
  assert.ok(!onNetwork({ ...ctx, identity: { ...ctx.identity, pinnedBlock: "00".repeat(32) } }));
  const main = NETWORKS.mainnet;
  const mainCtx: Context = {
    ...ctx,
    identity: { ok: true, network: "mainnet", magic: main.magic, systemStart: main.systemStart, pinnedBlock: main.pinnedBlock },
  };
  assert.ok(onNetwork(mainCtx, main));
  assert.ok(!onNetwork(ctx, main));
  // Mainnet: slot 4492800 is the first Shelley slot, 2020-07-29T21:44:51Z.
  assert.equal(new Date(slotOn(4492800n, main)).toISOString(), "2020-07-29T21:44:51.000Z");
  assert.equal(new Date(slotOn(86400n, NETWORKS.preprod)).toISOString(), "2022-06-21T00:00:00.000Z");
  assert.throws(() => slotOn(4492799n, main));
  assert.ok(paymentAddressPattern(main).test("61" + "43".repeat(28)));
  assert.ok(!paymentAddressPattern(main).test("60" + "43".repeat(28)));
  assert.ok(paymentAddressPattern(NETWORKS.preprod).test("00" + "43".repeat(56)));
  assert.equal(main.unit, "ADA");
  assert.equal(NETWORKS.preprod.unit, "tADA");
  assert.equal(main.badge, null);
});
