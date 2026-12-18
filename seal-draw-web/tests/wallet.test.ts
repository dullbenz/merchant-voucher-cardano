import { test } from "node:test";
import assert from "node:assert/strict";
import {
  account,
  available,
  context,
  funding,
  observed,
  orderQuote,
  other,
  sample,
  sampleId,
} from "./fixtures";
import { address } from "../src/cardano";
import { active, confirmed, label, onNetwork } from "../src/contract";
import { inspect, manifestDigest, pinned } from "../src/review";
import {
  errorText,
  noAddressMessage,
  identity,
  snapshot,
  WrongNetwork,
  WalletChanged,
  type Wallet,
} from "../src/lace";
const data = {
  key: "test",
  changeHex: account,
  receiveHex: account,
  inputs: [available],
  collateralRefs: [],
};
const ctx = await context();
const request = {
  deploymentId: ctx.deployment.id,
  action: "order" as const,
  draw: sample(ctx),
  params: { drawId: sampleId, qty: 1 },
  expectedRefs: [],
};
test("Lace UTxO decoding, network and digest pin", async () => {
  assert.match(address(account), /^addr_test1/);
  assert.equal(available.lovelace, "100000000");
  assert.ok(onNetwork(ctx));
  assert.ok(!onNetwork({ ...ctx, identity: { ...ctx.identity, magic: 2 } }));
  assert.ok(await pinned(ctx.deployment, ctx.deployment.manifestDigest));
  assert.ok(!(await pinned({ ...ctx.deployment, policy: "ff".repeat(28) }, ctx.deployment.manifestDigest)));
});
test("a matching digest cannot authorize a foreign namespace, factory unit or preset", async () => {
  const d = ctx.deployment;
  assert.equal(await pinned(d, ""), false);
  for (const change of [
    { id: "archived-deployment" },
    { id: "sealdraw-preprod-" + "ab".repeat(8) },
    { id: "sealdraw-mainnet-" + d.factoryHex.slice(2, 18) },
    { factoryUnit: d.factoryHex.slice(2) + "00" },
    { preset: { ...d.preset, id: "2" } },
    { network: "mainnet" },
  ]) {
    const other = { ...d, ...change };
    other.manifestDigest = await manifestDigest(other);
    assert.equal(await pinned(other, other.manifestDigest), false);
  }
});
test("testnet ID by itself permits only a snapshot, optional magic and account changes fail closed", async () => {
  const wallet: Wallet = {
    magicEnabled: false,
    api: {
      async getNetworkId() {
        return 0;
      },
      async getChangeAddress() {
        return account;
      },
      async getUtxos() {
        return [funding];
      },
      cip142: {
        async getNetworkMagic() {
          return 2;
        },
      },
      async signTx() {
        throw Error("unexpected sign");
      },
    },
  };
  let addressReads = 0;
  wallet.api.getChangeAddress = async () => {
    if (++addressReads === 1) throw { code: -2, info: "No addresses available" };
    return account;
  };
  const before = await snapshot(wallet);
  assert.equal(addressReads, 3);
  assert.deepEqual(before.inputs, [available]);
  await assert.rejects(identity({ ...wallet, magicEnabled: true }), WrongNetwork);
  wallet.api.getRewardAddresses = async () => {
    throw { code: -2, info: "No addresses available" };
  };
  wallet.api.getUnusedAddresses = async () => {
    throw new Error("No addresses available");
  };
  assert.equal((await snapshot(wallet, before)).receiveHex, account);
  for (const code of [-4, -3]) {
    wallet.api.getUnusedAddresses = async () => {
      throw { code, info: "No addresses available" };
    };
    await assert.rejects(snapshot(wallet, before), (err: { code: number }) => err.code === code);
  }
  assert.equal(errorText({ code: -2, info: "No addresses available" }), noAddressMessage);
  wallet.api.getChangeAddress = async () => "";
  await assert.rejects(snapshot(wallet, before), { message: noAddressMessage });
  wallet.api.getChangeAddress = async () => other;
  await assert.rejects(snapshot(wallet, before), WalletChanged);
  wallet.api.getNetworkId = async () => 1;
  await assert.rejects(identity(wallet), WrongNetwork);
});
test("the CBOR body and inline order bind the exact draw, owner, holder, fee, interval and outputs", () => {
  const good = orderQuote(ctx);
  assert.equal(inspect(ctx, data, request, good).walletNet, "-13176921");
  for (const bad of [
    { ...good, bodyHash: "00".repeat(32) },
    { ...good, feeLovelace: "1" },
    { ...good, walletNet: "0" },
    { ...good, outputs: [] },
    { ...good, inputs: [] },
    { ...good, validUntil: "1" },
    { ...good, unsignedTxCbor: good.unsignedTxCbor + "00" },
    { ...good, totalCollateral: "1" },
    orderQuote(ctx, { recipient: other }),
    orderQuote(ctx, { fee: 2000001 }),
    orderQuote(ctx, { expires: 181 }),
    orderQuote(ctx, { id: "ee".repeat(24) }),
    orderQuote(ctx, { withdraw: true }),
  ])
    assert.throws(() => inspect(ctx, data, request, bad));
});
test("unresolved delivery and rollbacks keep the original hash under observation", () => {
  const tx = observed(orderQuote(ctx));
  assert.ok(confirmed(tx));
  assert.ok(!active(tx));
  assert.equal(label({ ...tx, status: "unknown" }), "Checking submission");
  assert.ok(active({ ...tx, inclusion: { ...tx.inclusion!, depth: 1 } }));
  assert.ok(active({ ...tx, inclusion: { ...tx.inclusion!, slot: tx.validUntil } }));
  assert.ok(active({ ...tx, effects: "mismatch" }));
  assert.ok(active({ ...tx, status: "rolledBack" }));
  assert.ok(active({ ...tx, status: "expired", recovery: "track" }));
  assert.ok(!active({ ...tx, status: "expired", recovery: "rebuild" }));
});

import { readFileSync } from "node:fs";
import { valueDigest } from "../src/cardano";
import { slotTime } from "../src/review";
test("shared v1 asset serialization and exact slot boundaries on the build network", () => {
  const vectors = JSON.parse(
    readFileSync(new URL("../../spec/vectors/seal-draw-api-v1.json", import.meta.url), "utf8"),
  );
  for (const c of vectors.values) {
    const entries = c.amount.map((r: { unit: string; quantity: string }) => [r.unit, r.quantity]);
    assert.equal(valueDigest(Object.fromEntries(entries)), c.digest);
    assert.equal(valueDigest(Object.fromEntries(entries.reverse())), c.digest);
  }
  for (const t of vectors.times) assert.equal(slotTime(BigInt(t.slot)), Date.parse(t.iso));
});
