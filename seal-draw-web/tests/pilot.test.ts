import assert from "node:assert/strict";
import { test } from "node:test";
import { CborMap, CborTag, CborBytes, CborSimple, type CborObj } from "@harmoniclabs/cbor";
import blake from "blakejs";
import { bytes, decodeOutput, hash, hex, readUtxo } from "../src/cardano";
import { allow, type Request, type Intent } from "../src/contract";
import { inspect, manifestDigest, pinned, slotTime } from "../src/review";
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
const lock = (amount: number, unit: string, data: CborObj, fac = false) =>
  map(
    [0, b(fac ? d.factoryHex : d.scriptHex)],
    [1, seq(u(amount), multi(fac ? factory : d.policy, unit))],
    [2, seq(u(1), new CborTag(24n, new CborBytes(encode(data))))],
  );
const nonce = "55".repeat(32);
const draw = sample(ctx, "seal", id);
const create: Request = {
  action: "create",
  params: { presetId: d.preset.id, creatorSeedRef: available.ref },
  expectedRefs: [d.factoryRef, d.settingsRef!],
};
const contribute: Request = {
  action: "contribute",
  draw,
  params: { drawId: id, nonceHex32: nonce },
  expectedRefs: [draw.nodeRef!, draw.stateRef],
};

function quote(
  req: Request,
  opts: {
    script?: string;
    remaining?: number;
    nonce?: string;
    index?: number;
    settings?: string;
    acc?: string;
  } = {},
): Intent {
  const creating = req.action === "create";
  const inputs = creating ? [d.factoryRef, available.ref] : [available.ref, draw.nodeRef!];
  const reads = creating ? [opts.settings ?? d.settingsRef!, ...d.scriptRefs] : d.scriptRefs;
  const close = creating ? slotTime(lower + 900n) : Date.parse(draw.closeTime);
  const none = new CborTag(122n, seq());
  const terms = c(
    b(id),
    c(c(b(account.slice(2))), none),
    ...[1, 5000000, 3000000, 3000000, 8000000, 3000000, 1024, 8, close, close + 180000, close + 7200000].map(
      u,
    ),
  );
  const seed = opts.acc ?? hash(bytes(domain("node0") + "00000001" + d.policy + id));
  const node = lock(
    creating ? 3000000 : 18000000,
    id + "0001",
    c(terms, u(creating ? 0 : 3), u(0), b(seed), u(creating ? 0 : 1), none),
  );
  const outs: CborObj[] = creating
    ? [
        lock(11000000, id, c(terms, c(), none)),
        node,
        lock(
          2000000,
          domain("factory"),
          c(b(d.policy), u(1), u(opts.remaining ?? 4), u(Date.parse(d.admissionsEnd))),
          true,
        ),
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
      { k: u(9), v: multi(d.policy, id, id + "0001") },
      { k: u(14), v: seq(...requiredSigners.map(b)) },
    );
  const ex = seq(u(1000000), u(2000000));
  const red = creating ? c() : new CborTag(122n, seq(b(opts.nonce ?? nonce)));
  const redeemers = new CborMap([{ k: seq(u(0), u(opts.index ?? (creating ? 0 : 1))), v: seq(red, ex) }]);
  if (creating)
    redeemers.map.push({
      k: seq(u(1), u(0)),
      v: seq(c(terms, c(b(fundingTx), u(0)), c(b(d.factoryRef.split("#")[0]), u(0))), ex),
    });
  const wit = map([5, redeemers]);
  if (creating) wit.map.push({ k: u(7), v: new CborTag(258n, seq(b(opts.script ?? script))) });
  return {
    id: "pilot",
    action: req.action,
    manifestDigest: d.manifestDigest,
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
