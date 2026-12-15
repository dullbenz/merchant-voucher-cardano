import assert from "node:assert/strict";
import { test } from "node:test";
import { CborMap, CborTag, CborBytes, CborSimple, type CborObj } from "@harmoniclabs/cbor";
import blake from "blakejs";
import { bytes, decodeOutput, hash, hex, readUtxo } from "../src/cardano";
import {
  allow,
  capInput,
  MAX_TICKETS,
  presetV2,
  type Context,
  type Deployment,
  type LegacyDeployment,
  type Request,
  type Intent,
} from "../src/contract";
import { inspect, manifestDigest, pinned, pinnedFor, pinnedReleases, slotTime } from "../src/review";
import { account, available, codec, context, fundingTx, reserve, sample } from "./fixtures";

const { b, c, seq, u, map, encode } = codec;
const ctx = await context();
const d = ctx.deployment;
// Test-only dummy bytes exercise V3 hashing. No test script is evaluated or deployed.
const script = "420001";
const factory = blake.blake2bHex(bytes("03" + script), undefined, 28);
d.id = "seal-draw-preprod-" + factory.slice(0, 16);
d.factoryHex = "70" + factory;
const domain = (s: string) => hex(new TextEncoder().encode("SEALDRAW/v1/" + s));
d.factoryUnit = factory + domain("factory");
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
const lock = (amount: number, unit: string, data: CborObj, fac = false, dep: Deployment = d) =>
  map(
    [0, b(fac ? dep.factoryHex : dep.scriptHex)],
    [1, seq(u(amount), multi(fac ? dep.factoryHex.slice(2) : dep.policy, unit))],
    [2, seq(u(1), new CborTag(24n, new CborBytes(encode(data))))],
  );
const nonce = "55".repeat(32);
const draw = sample(ctx, "seal", id);
const create: Request = {
  deploymentId: d.id,
  action: "create",
  params: { presetId: d.preset.id, creatorSeedRef: available.ref },
  expectedRefs: [d.factoryRef, d.settingsRef!],
};
const contribute: Request = {
  deploymentId: d.id,
  action: "contribute",
  draw,
  params: { drawId: id, nonceHex32: nonce },
  expectedRefs: [draw.nodeRef!, draw.stateRef],
};

// A V2 release: its own factory, policy and script reference; the factory is
// only referenced at Create, and the preset's capacity is the 2^24 bound.
const script2 = "420003";
const factory2 = blake.blake2bHex(bytes("03" + script2), undefined, 28);
const policy2 = "14".repeat(28);
const d2: Deployment = {
  ...d,
  id: "seal-draw-preprod-" + factory2.slice(0, 16),
  policy: policy2,
  scriptHex: "70" + policy2,
  factoryHex: "70" + factory2,
  factoryUnit: factory2 + domain("factory"),
  factoryRef: "17".repeat(32) + "#0",
  scriptRefs: ["31".repeat(32) + "#0"],
  preset: { ...presetV2, id: "2" },
  factoryMode: "referenced",
  remainingCreates: undefined,
  admissionsEnd: undefined,
};
d2.manifestDigest = await manifestDigest(d2);
const ctx2: Context = { ...ctx, deployment: d2 };
const createV2 = (maxIssued?: string): Request => ({
  deploymentId: d2.id,
  action: "create",
  params: { presetId: "2", creatorSeedRef: available.ref, ...(maxIssued ? { maxIssued } : {}) },
  expectedRefs: [d2.factoryRef, d2.settingsRef!],
});

function quote(
  req: Request,
  opts: {
    script?: string;
    remaining?: number;
    nonce?: string;
    index?: number;
    settings?: string;
    acc?: string;
    dep?: Deployment;
    cap?: number;
    spendFactory?: boolean;
    factoryScript?: boolean;
    factoryOutput?: boolean;
    presetId?: number;
  } = {},
): Intent {
  const dep = opts.dep ?? d;
  const v2 = dep.factoryMode === "referenced";
  const creating = req.action === "create";
  const inputs = creating
    ? v2
      ? [available.ref, ...(opts.spendFactory ? [dep.factoryRef] : [])]
      : [dep.factoryRef, available.ref]
    : [available.ref, draw.nodeRef!];
  const reads = creating
    ? [opts.settings ?? dep.settingsRef!, ...dep.scriptRefs, ...(v2 && !opts.spendFactory ? [dep.factoryRef] : [])]
    : dep.scriptRefs;
  const close = creating ? slotTime(lower + 900n) : Date.parse(draw.closeTime);
  const none = new CborTag(122n, seq());
  const capacity = opts.cap ?? (v2 ? MAX_TICKETS : 8);
  const terms = c(
    b(id),
    c(c(b(account.slice(2))), none),
    ...[opts.presetId ?? (v2 ? 2 : 1), 5000000, 3000000, 3000000, 8000000, 3000000, 1024, capacity, close, close + 180000, close + 7200000].map(
      u,
    ),
  );
  const seed = opts.acc ?? hash(bytes(domain("node0") + "00000001" + dep.policy + id));
  const node = lock(
    creating ? 3000000 : 18000000,
    id + "0001",
    c(terms, u(creating ? 0 : 3), u(0), b(seed), u(creating ? 0 : 1), none),
    false,
    dep,
  );
  const factoryOut = () =>
    lock(
      2000000,
      domain("factory"),
      c(b(dep.policy), u(1), u(opts.remaining ?? 4), u(Date.parse(d.admissionsEnd!))),
      true,
      dep,
    );
  const outs: CborObj[] = creating
    ? [
        lock(11000000, id, c(terms, c(), none), false, dep),
        node,
        ...(!v2 || opts.factoryOutput ? [factoryOut()] : []),
      ]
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
  if (creating && (!v2 || opts.factoryScript))
    wit.map.push({ k: u(7), v: new CborTag(258n, seq(b(opts.script ?? (v2 ? script2 : script)))) });
  return {
    id: "pilot",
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

test("Create binds the factory, its admission, Settings, creator and initial node", async () => {
  assert.ok(await pinned(d, d.manifestDigest));
  assert.ok(!allow({ ...ctx, deployment: { ...d, settingsRef: undefined } }, "create"));
  assert.equal(inspect(ctx, wallet, create, quote(create)).walletNet, "-15000000");
  for (const bad of [{ script: "420002" }, { remaining: 5 }, { settings: available.ref }, { acc: nonce }])
    assert.throws(() => inspect(ctx, wallet, create, quote(create, bad)));
});
test("optional contribution must be the nonce on this node's spend redeemer", () => {
  assert.equal(inspect(ctx, wallet, contribute, quote(contribute)).walletNet, "-1000000");
  for (const bad of [{ nonce: "33".repeat(32) }, { index: 0 }])
    assert.throws(() => inspect(ctx, wallet, contribute, quote(contribute, bad)));
});
test("V2 Create references the factory, runs no factory script and mints only pot and node", async () => {
  assert.ok(await pinned(d2, d2.manifestDigest));
  // A V2 manifest carrying the pilot's counted-factory fields is not V2.
  assert.ok(!(await pinned({ ...d2, remainingCreates: 4 }, d2.manifestDigest)));
  assert.ok(!(await pinned({ ...d2, factoryMode: undefined }, d2.manifestDigest)));
  const open = createV2();
  assert.equal(inspect(ctx2, wallet, open, quote(open, { dep: d2 })).walletNet, "-15000000");
  // The creator's optional cap is reviewed exactly; no cap means the 2^24 bound.
  const capped = createV2("12");
  assert.equal(inspect(ctx2, wallet, capped, quote(capped, { dep: d2, cap: 12 })).walletNet, "-15000000");
  const top = createV2(String(MAX_TICKETS));
  assert.equal(inspect(ctx2, wallet, top, quote(top, { dep: d2 })).walletNet, "-15000000");
  for (const [req, bad] of [
    [capped, { dep: d2, cap: 13 }],
    [capped, { dep: d2 }],
    [open, { dep: d2, cap: 12 }],
    [open, { dep: d2, spendFactory: true }],
    [open, { dep: d2, factoryScript: true }],
    [open, { dep: d2, factoryOutput: true }],
    [open, { dep: d2, presetId: 1 }],
    [open, { dep: d2, settings: available.ref }],
    [createV2("0"), { dep: d2, cap: 0 }],
    [createV2(String(MAX_TICKETS + 1)), { dep: d2, cap: MAX_TICKETS + 1 }],
  ] as const)
    assert.throws(() => inspect(ctx2, wallet, req, quote(req, bad)));
  // The pilot never takes a cap, and a pilot quote is not a V2 quote.
  const pilotCap: Request = { ...create, params: { ...create.params, maxIssued: "8" } };
  assert.throws(() => inspect(ctx, wallet, pilotCap, quote(pilotCap)));
  assert.throws(() => inspect(ctx2, wallet, open, quote(open)));
});
test("a draining pilot keeps orders, fills and exits but never creates; recovery stops new orders", async () => {
  const legacyOf = (phase: "drain" | "recovery"): LegacyDeployment => ({
    ...d,
    capabilities: d.capabilities.filter((a) => a !== "create"),
    writeMode: "open",
    phase,
  });
  const drain = legacyOf("drain");
  const mixed: Context = { ...ctx2, legacyDeployments: [drain] };
  assert.ok(allow(mixed, "create", d2.id));
  assert.ok(!allow(mixed, "create", d.id));
  for (const action of ["order", "fill", "cancel", "contribute", "refund", "claim", "close", "reclaim"] as const)
    assert.ok(allow(mixed, action, d.id), action);
  const recovering: Context = { ...ctx2, legacyDeployments: [legacyOf("recovery")] };
  assert.ok(!allow(recovering, "order", d.id));
  for (const action of ["fill", "cancel", "contribute", "refund", "claim", "close", "reclaim"] as const)
    assert.ok(allow(recovering, action, d.id), action);
  // An unknown release is never allowed.
  assert.ok(!allow(mixed, "cancel", "seal-draw-preprod-" + "00".repeat(8)));
  // The pilot is signed for only under this build's legacy pin, never the current one.
  assert.ok(await pinnedFor(mixed, drain, d2.manifestDigest, [d.manifestDigest]));
  assert.ok(!(await pinnedFor(mixed, drain, d2.manifestDigest, [])));
  assert.ok(!(await pinnedFor(mixed, drain, d.manifestDigest, [d.manifestDigest])));
  assert.ok(!(await pinnedFor(mixed, { ...drain }, d2.manifestDigest, [d.manifestDigest])));
  assert.ok(await pinnedFor(mixed, d2, d2.manifestDigest, [d.manifestDigest]));
  // A pilot draw's quote is reviewed against the pilot, by the release the request names.
  assert.equal(inspect(mixed, wallet, contribute, quote(contribute)).walletNet, "-1000000");
  assert.throws(() => inspect(mixed, wallet, { ...contribute, deploymentId: d2.id }, quote(contribute)));
  assert.throws(() => inspect(mixed, wallet, contribute, { ...quote(contribute), manifestDigest: d2.manifestDigest }));
  // Without the pilot served, its quotes are refused outright.
  assert.throws(() => inspect(ctx2, wallet, contribute, quote(contribute)));
  // A pilot Create is refused even with an otherwise valid pilot quote.
  assert.throws(() => inspect(mixed, wallet, create, quote(create)));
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
test("each release is pinned on its own: a bad or missing V2 pin leaves the pilot signable", async () => {
  const legacy: LegacyDeployment = { ...d, capabilities: d.capabilities.filter((a) => a !== "create"), writeMode: "open", phase: "drain" };
  const both: Context = { ...ctx2, legacyDeployments: [legacy] };
  assert.deepEqual(await pinnedReleases(both, d2.manifestDigest, [d.manifestDigest]), [d2.id, d.id]);
  assert.deepEqual(await pinnedReleases(both, "ee".repeat(32), [d.manifestDigest]), [d.id]);
  assert.deepEqual(await pinnedReleases(both, undefined, [d.manifestDigest]), [d.id]);
  assert.deepEqual(await pinnedReleases(both, d2.manifestDigest, []), [d2.id]);
  // A legacy pin equal to the current pin never authorizes the older release.
  assert.deepEqual(await pinnedReleases(both, d.manifestDigest, [d.manifestDigest]), []);
});
test("with no current release served, the pilot's exits, fills and settlement stay reviewable; create is refused", async () => {
  const legacy: LegacyDeployment = { ...d, capabilities: d.capabilities.filter((a) => a !== "create"), writeMode: "open", phase: "recovery" };
  const alone: Context = { ...ctx, deployment: null, legacyDeployments: [legacy] };
  assert.deepEqual(await pinnedReleases(alone, undefined, [d.manifestDigest]), [d.id]);
  for (const action of ["fill", "cancel", "contribute", "claim", "refund", "close", "reclaim", "burnLosing"] as const)
    assert.ok(allow(alone, action, d.id), action);
  assert.ok(!allow(alone, "order", d.id));
  assert.ok(!allow(alone, "create", d.id));
  assert.ok(!allow(alone, "create"));
  assert.equal(inspect(alone, wallet, contribute, quote(contribute)).walletNet, "-1000000");
  assert.throws(() => inspect(alone, wallet, create, quote(create)));
  // An older release's own write mode still applies.
  const paused: Context = { ...alone, legacyDeployments: [{ ...legacy, writeMode: "disabled" }] };
  assert.ok(!allow(paused, "refund", d.id));
  const closing: Context = { ...alone, legacyDeployments: [{ ...legacy, writeMode: "exits" }] };
  assert.ok(allow(closing, "refund", d.id));
  assert.ok(!allow(closing, "fill", d.id));
});
