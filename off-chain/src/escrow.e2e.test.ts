// @ts-expect-error plain ES module without type declarations
import { topupOnTestChain } from "./test-faucet.mjs";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, deserializeAddress, MeshWallet, type NetworkInput, type UTxO, YaciProvider } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import { decodeLotDatum, type DrawTerms, fillAcc, parseReceiptName, transcriptRoot } from "./encoding.js";
import { Escrow, LIMITS, type OrderUtxo, refOf } from "./escrow.js";
import { hasBundledBlueprint, lotteryScripts, REFUND_DELAY_MS } from "./lottery.js";
import { resolveNetwork, resolveNetworkMagic, waitForTx, waitUntil } from "./node.js";
import { chainTime, DEFAULT_PARAMS, launchSettings, ProtocolSettings } from "./settings.js";

// Devnet end-to-end tests (spec/acceptance.md, "Devnet end-to-end"): every
// action built by the real builders, signed, and judged by cardano-node
// inside Yaci DevKit. They run only in the devnet phase of `just test`, which
// starts the devnet; without one they fail, never skip.
//
// Two instances of the same compiled validator are deployed: the canonical
// one (seven-day refund delay) and a TEST INSTANCE with a 120 s delay, whose
// test names say so. Results from the test instance show the exit paths on a
// real node; they do not show the seven-day constant.
//
// Transactions the tests expect the node to reject are built without local
// evaluation (`Escrow.unevaluated`), so the node, not the local evaluator, is
// what rejects them. Each test uses its own wallets, so the tests run
// concurrently; E12 runs last and reads what the others recorded.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
if (indexerUrl === "") {
  throw new Error("The devnet end-to-end tests need a devnet (INDEXER_URL). `just test` starts one.");
}
if (!hasBundledBlueprint()) {
  throw new Error("No bundled blueprint: build the on-chain component first.");
}

/** The test instance's refund delay. */
const TEST_DELAY_MS = 120_000;
const CREATE_TTL_MS = 20_000;
const SHORT_SALE_MS = 75_000;
const LONG_SALE_MS = 3_600_000;
const PRICE = 5_000_000n;
const ADA = 1_000_000n;

const provider = new YaciProvider(indexerUrl, adminUrl);
let network: NetworkInput;
let magic: number;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- Wallets ----------

// One faucet call at a time: concurrent top-ups race for the faucet's UTxOs.
let faucet: Promise<unknown> = Promise.resolve();
function topup(address: string, ada: string): Promise<void> {
  const run = faucet.then(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        await topupOnTestChain(provider, address, ada);
        return;
      } catch (e) {
        if (attempt >= 5) throw e;
        await wait(2000);
      }
    }
  });
  faucet = run.catch(() => undefined);
  return run;
}

type Actor = { name: string; wallet: MeshWallet; address: string; keyHash: string };

async function actor(name: string, ada = "500"): Promise<Actor> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  // One small UTxO for collateral, one to spend.
  await topup(address, "10");
  await topup(address, ada);
  for (let i = 0; i < 90; i++) {
    if ((await provider.fetchAddressUTxOs(address)).length >= 2) break;
    await wait(1000);
  }
  return { name, wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
}

async function balance(address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce((sum, u) => sum + lovelaceOf(u), 0n);
}

const lovelaceOf = (u: UTxO) =>
  BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

/** A value as sorted [unit, quantity] pairs, for exact comparison. */
const valueOf = (amount: { unit: string; quantity: string }[]) =>
  amount.map((a) => [a.unit, BigInt(a.quantity).toString()]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

// ---------- Submitting and recording ----------

type BudgetRecord = {
  instance: "canonical" | "test";
  action: string;
  txHash: string;
  bytes: number;
  mem: string;
  steps: string;
  redeemers: number;
  fee: string;
};
const budgets: BudgetRecord[] = [];

function instanceOf(escrow: Escrow): "canonical" | "test" {
  return escrow.refundDelayMs === REFUND_DELAY_MS ? "canonical" : "test";
}

/** Sign, submit, wait until the indexer shows it (and the payer's change), record its size and budget. */
async function submit(
  built: BuiltTx,
  payer: Actor,
  record?: { escrow: Escrow; action: string },
): Promise<string> {
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, payer.address);
  if (record) {
    budgets.push({
      instance: instanceOf(record.escrow),
      action: record.action,
      txHash: built.txHash,
      bytes: (built.signedTx ?? built.tx).length / 2,
      mem: built.exUnits.mem.toString(),
      steps: built.exUnits.steps.toString(),
      redeemers: built.redeemers.length,
      fee: built.fee.toString(),
    });
  }
  return built.txHash;
}

// The node's reasons, as cardano-node 10/11 reports them through the submit API.
const SCRIPT_FAILURE = /ValidationTagMismatch \(IsValid True\) \(FailedUnexpectedly \(PlutusFailure/;
const OUTSIDE_VALIDITY = /OutsideValidityIntervalUTxO/;
const BAD_INPUTS = /BadInputsUTxO/;

/** An error with its code and every cause, so the node's own reason is in the text. */
function describeError(e: unknown, depth = 0): string {
  if (depth > 4 || e === undefined || e === null) return "";
  if (typeof e !== "object") return String(e);
  const o = e as { code?: unknown; message?: unknown; cause?: unknown; data?: unknown; info?: unknown; response?: { data?: unknown } };
  const parts = [o.code, o.message, o.data, o.info, o.response?.data]
    .filter((x) => x !== undefined && x !== "")
    .map((x) => (typeof x === "string" ? x : JSON.stringify(x)));
  const cause = describeError(o.cause, depth + 1);
  return [...parts, cause && `<- ${cause}`].filter(Boolean).join(" ");
}

/** Submit a transaction the node must refuse; it must never appear on chain. */
async function expectRejected(built: BuiltTx, reason: RegExp, what: string): Promise<string> {
  await built.sign();
  let message = "";
  try {
    await built.submit();
  } catch (e) {
    message = describeError(e);
  }
  expect(message, `${what}: the node accepted it`).not.toBe("");
  console.info(`[rejected by the node] ${what}: ${message.slice(0, 1500)}`);
  expect(message, what).toMatch(reason);
  await wait(3000);
  expect(await txOutputs(built.txHash), `${what}: it is on chain`).toEqual([]);
  return message;
}

/** The outputs of a transaction on chain, spent or not; [] if it is not on chain. */
async function txOutputs(txHash: string): Promise<UTxO[]> {
  try {
    return await provider.fetchUTxOs(txHash);
  } catch {
    return [];
  }
}

/** The on-chain output a built transaction made under `label`. */
async function labeledOutput(built: BuiltTx, label: string): Promise<UTxO> {
  const index = built.outputs.findIndex((o) => o.label === label);
  expect(index, `no output labeled ${label}`).toBeGreaterThanOrEqual(0);
  const found = (await txOutputs(built.txHash)).find((u) => u.input.outputIndex === index);
  expect(found, `output ${label} not on chain`).toBeDefined();
  return found!;
}

/** The output holds exactly `lovelace` and nothing else, at `address`. */
async function expectPayout(built: BuiltTx, address: string, lovelace: bigint): Promise<void> {
  const out = await labeledOutput(built, "payout");
  expect(out.output.address).toBe(address);
  expect(valueOf(out.output.amount)).toEqual([["lovelace", lovelace.toString()]]);
}

// ---------- Draw steps ----------

async function openDraw(
  escrow: Escrow,
  creator: Actor,
  options: { saleMs: number; seed?: bigint; ticketPrice?: bigint },
): Promise<{ drawId: string; terms: DrawTerms }> {
  const now = await chainTime(provider);
  const closeTime = Math.ceil((now + CREATE_TTL_MS + options.saleMs) / 1000) * 1000;
  const c = await escrow.createDraw(creator.wallet, {
    closeTime,
    ticketPrice: options.ticketPrice ?? PRICE,
    seed: options.seed ?? 0n,
    ttlMs: CREATE_TTL_MS,
  });
  await submit(c.built, creator, { escrow, action: "CreateDraw" });
  const state = await escrow.read(c.drawId);
  expect(state.pot?.terms).toEqual(c.terms);
  expect(lovelaceOf(state.pot!.utxo)).toBe(c.terms.potDeposit + c.terms.seed);
  expect(state.shards.map((s) => [s.index, s.sold, s.refunded, lovelaceOf(s.utxo)])).toEqual([
    [0, 0, 0, c.terms.shardDeposit],
    [1, 0, 0, c.terms.shardDeposit],
  ]);
  return { drawId: c.drawId, terms: c.terms };
}

async function placeOrder(
  escrow: Escrow,
  buyer: Actor,
  terms: DrawTerms,
  qty: number,
  extra: { maxFillerFee?: bigint; receiptLovelace?: bigint } = {},
): Promise<OrderUtxo & { fee: bigint }> {
  const o = await escrow.placeOrder(buyer.wallet, { terms, qty, ...extra });
  await submit(o.built, buyer, { escrow, action: "PlaceOrder" });
  const order = (await escrow.read(terms.drawId)).orders.find((x) => x.utxo.input.txHash === o.built.txHash);
  expect(order, "order not found at the script address").toBeDefined();
  expect(lovelaceOf(order!.utxo)).toBe(o.funding);
  expect(order!.utxo.output.amount).toHaveLength(1);
  return { ...order!, fee: o.built.fee };
}

async function shardOf(escrow: Escrow, drawId: string, index: number) {
  const shard = (await escrow.read(drawId)).shards.find((s) => s.index === index);
  expect(shard, `shard ${index} not found`).toBeDefined();
  return shard!;
}

async function fillOn(escrow: Escrow, filler: Actor, order: OrderUtxo, index: number) {
  const shard = await shardOf(escrow, order.terms.drawId, index);
  const f = await escrow.fill(filler.wallet, order, shard);
  await submit(f.built, filler, { escrow, action: "Fill" });
  return { ...f, shard };
}

/** The holder's UTxO holding a receipt token named `name`. */
async function receiptUtxo(escrow: Escrow, holder: Actor, name: string): Promise<UTxO> {
  const unit = escrow.policyId + name;
  const found = (await provider.fetchAddressUTxOs(holder.address)).find((u) =>
    u.output.amount.some((a) => a.unit === unit && a.quantity === "1"),
  );
  expect(found, "receipt not at the holder's address").toBeDefined();
  return found!;
}

// ---------- Instances ----------

type Instances = { settings: ProtocolSettings; canonical: Escrow; test: Escrow };

/** A Settings instance owned by `admin`, both lottery instances bound to it, and their reference scripts. */
async function deployInstances(admin: Actor): Promise<Instances> {
  const input = { provider, wallet: admin.wallet, network };
  const launch = await launchSettings({ ...input, applyDelay: 0, params: DEFAULT_PARAMS });
  await submit(launch.built, admin);
  const settings = new ProtocolSettings({ ...input, deployment: launch.deployment, proposeTtlMs: 30_000 });
  const make = (refundDelayMs: number) =>
    new Escrow({
      provider,
      network,
      scripts: lotteryScripts({ settings: settings.ref, networkMagic: magic, refundDelayMs }, 0),
    });
  const canonical = make(REFUND_DELAY_MS);
  const test = make(TEST_DELAY_MS);
  for (const escrow of [canonical, test]) {
    const d = await escrow.deployReferenceScript(admin.wallet);
    await submit(d.built, admin);
    escrow.useScriptRef(await labeledOutput(d.built, "script"));
  }
  expect(canonical.policyId).not.toBe(test.policyId);
  return { settings, canonical, test };
}

let shared: Instances;

beforeAll(async () => {
  network = await resolveNetwork(
    { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: [] },
    provider,
  );
  magic = await resolveNetworkMagic(
    { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: [] },
    provider,
  );
  shared = await deployInstances(await actor("platform", "300"));
}, 600_000);

const LONG = 1_200_000;

describe.concurrent("LotBill escrow on a Yaci devnet", () => {
  it("E1 settings: pause blocks new draws and nothing else", async () => {
    const [admin, creator, buyer, filler] = await Promise.all([
      actor("platform-e1", "300"),
      actor("creator"),
      actor("buyer"),
      actor("filler"),
    ]);
    // Its own Settings, so pausing it affects no other test.
    const { settings, canonical, test } = await deployInstances(admin);

    // Before the pause: an open draw with two orders on the canonical
    // instance, and a receipt on a test-instance draw.
    const open = await openDraw(canonical, creator, { saleMs: LONG_SALE_MS });
    const toFill = await placeOrder(canonical, buyer, open.terms, 2);
    const toCancel = await placeOrder(canonical, buyer, open.terms, 1);
    const short = await openDraw(test, creator, { saleMs: SHORT_SALE_MS });
    const bought = await placeOrder(test, buyer, short.terms, 3);
    const filled = await fillOn(test, filler, bought, 0);

    const setPaused = async (paused: boolean) => {
      const p = await settings.proposePaused(paused);
      await submit(p.built, admin);
      await waitUntil(provider, p.applyAfter);
      await submit(await settings.apply(), admin);
      expect((await settings.read()).params.pauseNewDraws).toBe(paused);
    };
    await setPaused(true);

    // New draws: the builder refuses with the reason, and the node rejects
    // the transaction built anyway, on both instances.
    const closeTime = Math.ceil(((await chainTime(provider)) + CREATE_TTL_MS + LONG_SALE_MS) / 1000) * 1000;
    await expect(canonical.createDraw(creator.wallet, { closeTime, ticketPrice: PRICE, ttlMs: CREATE_TTL_MS })).rejects.toThrow(/paused/);
    for (const escrow of [canonical, test]) {
      const forced = await escrow
        .unevaluated()
        .createDraw(creator.wallet, { closeTime, ticketPrice: PRICE, ttlMs: CREATE_TTL_MS, unchecked: true });
      await expectRejected(forced.built, SCRIPT_FAILURE, `create while paused (${instanceOf(escrow)})`);
    }

    // Nothing else: fill, cancel and refund still work while paused.
    const f = await fillOn(canonical, filler, toFill, 1);
    expect(parseReceiptName(f.receipt)).toMatchObject({ index: 1, start: 0, qty: 2 });
    const cancel = await canonical.cancel(buyer.wallet, toCancel);
    await submit(cancel.built, buyer, { escrow: canonical, action: "Cancel" });
    await expectPayout(cancel.built, buyer.address, lovelaceOf(toCancel.utxo));

    await waitUntil(provider, test.refundsOpenAt(short.terms));
    const shard = await shardOf(test, short.drawId, 0);
    const refund = await test.refund(buyer.wallet, await receiptUtxo(test, buyer, filled.receipt), shard);
    await submit(refund.built, buyer, { escrow: test, action: "Refund" });
    await expectPayout(refund.built, buyer.address, 3n * PRICE);

    // Unpaused, draws open again.
    await setPaused(false);
    await openDraw(canonical, creator, { saleMs: LONG_SALE_MS });
  }, LONG);

  it("E2 order: bulk order becomes one receipt with a contiguous range", async () => {
    const { canonical } = shared;
    const [creator, buyer, filler] = await Promise.all([actor("creator"), actor("buyer"), actor("filler")]);
    const draw = await openDraw(canonical, creator, { saleMs: LONG_SALE_MS });
    const buyerBefore = await balance(buyer.address);
    const o1 = await placeOrder(canonical, buyer, draw.terms, 3);
    const o2 = await placeOrder(canonical, buyer, draw.terms, 4);
    const fillerBefore = await balance(filler.address);

    const f1 = await fillOn(canonical, filler, o1, 0);
    const f2 = await fillOn(canonical, filler, o2, 0);

    // One receipt per order, ranges [0, 3) and [3, 7) on shard 0.
    expect(parseReceiptName(f1.receipt)).toEqual({ drawId: draw.drawId, index: 0, start: 0, qty: 3 });
    expect(parseReceiptName(f2.receipt)).toEqual({ drawId: draw.drawId, index: 0, start: 3, qty: 4 });
    for (const f of [f1, f2]) {
      const r = await labeledOutput(f.built, "receipt");
      expect(r.output.address).toBe(buyer.address);
      expect(valueOf(r.output.amount)).toEqual(
        valueOf([
          { unit: "lovelace", quantity: LIMITS.minReceiptLovelace.toString() },
          { unit: canonical.policyId + f.receipt, quantity: "1" },
        ]),
      );
    }

    // The shard: 7 sold, deposit + 7 tickets, accumulator over both fills.
    const shard = await shardOf(canonical, draw.drawId, 0);
    expect([shard.sold, shard.refunded]).toEqual([7, 0]);
    expect(lovelaceOf(shard.utxo)).toBe(draw.terms.shardDeposit + 7n * PRICE);
    const acc0 = f1.shard.acc;
    expect(shard.acc).toBe(fillAcc(fillAcc(acc0, f1.receipt, refOf(o1.utxo)), f2.receipt, refOf(o2.utxo)));

    // To the lovelace: the filler gains each order's fee less each network
    // fee; the buyer pays funding and fees and holds both receipts' ADA.
    const fee = o1.maxFillerFee;
    expect((await balance(filler.address)) - fillerBefore).toBe(2n * fee - f1.built.fee - f2.built.fee);
    const funding = (o: typeof o1) => lovelaceOf(o.utxo);
    expect(buyerBefore - (await balance(buyer.address))).toBe(
      funding(o1) + o1.fee + funding(o2) + o2.fee - 2n * LIMITS.minReceiptLovelace,
    );
  }, LONG);

  it("E3 contention: losing fill is rejected and refilled without the buyer signing", async () => {
    const { canonical } = shared;
    const [creator, buyerA, buyerB, filler] = await Promise.all([
      actor("creator"),
      actor("buyer-a"),
      actor("buyer-b"),
      actor("filler"),
    ]);
    const draw = await openDraw(canonical, creator, { saleMs: LONG_SALE_MS });
    const oA = await placeOrder(canonical, buyerA, draw.terms, 2);
    const oB = await placeOrder(canonical, buyerB, draw.terms, 3);

    // Two fills built on the same shard state.
    const shard = await shardOf(canonical, draw.drawId, 0);
    const winner = await canonical.fill(filler.wallet, oA, shard);
    const loser = await canonical.fill(filler.wallet, oB, shard);
    await submit(winner.built, filler, { escrow: canonical, action: "Fill" });
    await expectRejected(loser.built, BAD_INPUTS, "fill on a spent shard state");

    // Rebuilt on the successor by the filler alone.
    const refill = await fillOn(canonical, filler, oB, 0);
    expect(refill.built.signers.keyHashes).not.toContain(buyerB.keyHash);
    expect(parseReceiptName(refill.receipt)).toMatchObject({ index: 0, start: 2, qty: 3 });
    const r = await labeledOutput(refill.built, "receipt");
    expect(r.output.address).toBe(buyerB.address);
    expect((await canonical.read(draw.drawId)).orders).toHaveLength(0);
  }, LONG);

  it("E4 contention: two chained fills on one shard both confirm", async () => {
    const { canonical } = shared;
    const [creator, buyer, filler] = await Promise.all([actor("creator"), actor("buyer"), actor("filler")]);
    const draw = await openDraw(canonical, creator, { saleMs: LONG_SALE_MS });
    const oC = await placeOrder(canonical, buyer, draw.terms, 2);
    const oD = await placeOrder(canonical, buyer, draw.terms, 5);

    const shard = await shardOf(canonical, draw.drawId, 1);
    const first = await canonical.fill(filler.wallet, oC, shard);
    const pending = canonical.successorOf(first.built, shard, first.successor);
    const second = await canonical.fill(filler.wallet, oD, pending, { after: first.built });
    for (const f of [first, second]) {
      await f.built.sign();
      await f.built.submit();
    }
    await waitForTx(provider, first.built.txHash);
    await waitForTx(provider, second.built.txHash, filler.address);

    const after = await shardOf(canonical, draw.drawId, 1);
    expect([after.sold, lovelaceOf(after.utxo)]).toEqual([7, draw.terms.shardDeposit + 7n * PRICE]);
    expect(parseReceiptName(second.receipt)).toMatchObject({ index: 1, start: 2, qty: 5 });
    expect(after.acc).toBe(second.successor.acc);
  }, LONG);

  it("E5 race: fill and cancel of one order, exactly one confirms", async () => {
    const { canonical } = shared;
    const [creator, buyer, filler] = await Promise.all([actor("creator"), actor("buyer"), actor("filler")]);
    const draw = await openDraw(canonical, creator, { saleMs: LONG_SALE_MS });
    const order = await placeOrder(canonical, buyer, draw.terms, 1);

    const fill = await canonical.fill(filler.wallet, order, await shardOf(canonical, draw.drawId, 0));
    const cancel = await canonical.cancel(buyer.wallet, order);
    await Promise.all([fill.built.sign(), cancel.built.sign()]);
    const submitted = await Promise.allSettled([fill.built.submit(), cancel.built.submit()]);

    let landed: boolean[] = [false, false];
    for (let i = 0; i < 30 && !landed.some(Boolean); i++) {
      await wait(1000);
      landed = [
        (await txOutputs(fill.built.txHash)).length > 0,
        (await txOutputs(cancel.built.txHash)).length > 0,
      ];
    }
    await wait(5000);
    landed = [
      (await txOutputs(fill.built.txHash)).length > 0,
      (await txOutputs(cancel.built.txHash)).length > 0,
    ];
    console.info(`[race] submits: ${submitted.map((s) => s.status).join(", ")}; landed (fill, cancel): ${landed}`);
    expect(landed.filter(Boolean)).toHaveLength(1);
    expect((await canonical.read(draw.drawId)).orders).toHaveLength(0);
    if (landed[1]) await expectPayout(cancel.built, buyer.address, lovelaceOf(order.utxo));
  }, LONG);

  it("E6 stale: fill past its validity is rejected; pending fill becomes confirmed", async () => {
    const { canonical } = shared;
    const [creator, buyer, filler] = await Promise.all([actor("creator"), actor("buyer"), actor("filler")]);
    const draw = await openDraw(canonical, creator, { saleMs: LONG_SALE_MS });
    const order = await placeOrder(canonical, buyer, draw.terms, 2);
    const shard = await shardOf(canonical, draw.drawId, 1);

    const now = await chainTime(provider);
    const stale = await canonical.fill(filler.wallet, order, shard, { until: now + 3000 });
    await waitUntil(provider, now + 6000);
    await expectRejected(stale.built, OUTSIDE_VALIDITY, "fill past its validity");

    const fresh = await canonical.fill(filler.wallet, order, shard);
    await fresh.built.sign();
    await fresh.built.submit();
    const seen: string[] = [];
    for (let i = 0; i < 60; i++) {
      const status = (await txOutputs(fresh.built.txHash)).length > 0 ? "confirmed" : "pending";
      if (seen.at(-1) !== status) seen.push(status);
      if (status === "confirmed") break;
      await wait(500);
    }
    expect(seen).toEqual(["pending", "confirmed"]);
    await waitForTx(provider, fresh.built.txHash, filler.address);
    expect((await canonical.read(draw.drawId)).orders).toHaveLength(0);
    const r = await labeledOutput(fresh.built, "receipt");
    expect(r.output.address).toBe(buyer.address);
  }, LONG);

  it("E7 close: fill bounded past close is rejected; unfilled order is cancelled in full after close", async () => {
    const { canonical } = shared;
    const [creator, buyer, filler] = await Promise.all([actor("creator"), actor("buyer"), actor("filler")]);
    const draw = await openDraw(canonical, creator, { saleMs: SHORT_SALE_MS });
    const late = await placeOrder(canonical, buyer, draw.terms, 2);
    const unfilled = await placeOrder(canonical, buyer, draw.terms, 3);

    await waitUntil(provider, draw.terms.closeTime + 1000);
    const shard = await shardOf(canonical, draw.drawId, 0);
    const forced = await canonical
      .unevaluated()
      .fill(filler.wallet, late, shard, { until: (await chainTime(provider)) + 60_000 });
    await expectRejected(forced.built, SCRIPT_FAILURE, "fill bounded past close");

    const cancel = await canonical.cancel(buyer.wallet, unfilled);
    await submit(cancel.built, buyer, { escrow: canonical, action: "Cancel" });
    await expectPayout(cancel.built, buyer.address, lovelaceOf(unfilled.utxo));
    expect((await shardOf(canonical, draw.drawId, 0)).sold).toBe(0);
  }, LONG);

  it("E8 window: refund and reclaim before T_r are rejected", async () => {
    const { canonical } = shared;
    const [creator, buyer, filler] = await Promise.all([actor("creator"), actor("buyer"), actor("filler")]);
    const draw = await openDraw(canonical, creator, { saleMs: SHORT_SALE_MS, seed: 10n * ADA });
    const order = await placeOrder(canonical, buyer, draw.terms, 2);
    const filled = await fillOn(canonical, filler, order, 0);

    await waitUntil(provider, draw.terms.closeTime + 1000);
    const now = await chainTime(provider);
    expect(canonical.refundsOpenAt(draw.terms) - now).toBeGreaterThan(REFUND_DELAY_MS - 600_000);
    const state = await canonical.read(draw.drawId);
    const refund = await canonical
      .unevaluated()
      .refund(buyer.wallet, await receiptUtxo(canonical, buyer, filled.receipt), state.shards[0], { from: now });
    await expectRejected(refund.built, SCRIPT_FAILURE, "refund before T_r");
    const reclaim = await canonical.unevaluated().reclaimPot(creator.wallet, state.pot!, { from: now });
    await expectRejected(reclaim.built, SCRIPT_FAILURE, "reclaim before T_r");
  }, LONG);

  it("E9 refund (120 s test instance): refunds, reclaim and close return exact amounts", async () => {
    const { test } = shared;
    const [creator, buyerA, buyerB, filler] = await Promise.all([
      actor("creator"),
      actor("buyer-a"),
      actor("buyer-b"),
      actor("filler"),
    ]);
    const draw = await openDraw(test, creator, { saleMs: SHORT_SALE_MS, seed: 10n * ADA });
    const oA = await placeOrder(test, buyerA, draw.terms, 3);
    const oB = await placeOrder(test, buyerB, draw.terms, 2);
    const fA = await fillOn(test, filler, oA, 0);
    const fB = await fillOn(test, filler, oB, 1);

    await waitUntil(provider, test.refundsOpenAt(draw.terms));
    let paidOut = 0n;
    for (const [buyer, f, qty] of [
      [buyerA, fA, 3n],
      [buyerB, fB, 2n],
    ] as const) {
      const shard = await shardOf(test, draw.drawId, f.successor.index);
      const r = await test.refund(buyer.wallet, await receiptUtxo(test, buyer, f.receipt), shard);
      await submit(r.built, buyer, { escrow: test, action: "Refund" });
      await expectPayout(r.built, buyer.address, qty * PRICE);
      const after = await labeledOutput(r.built, "shard");
      expect(lovelaceOf(after)).toBe(draw.terms.shardDeposit);
      paidOut += qty * PRICE;
    }

    const state = await test.read(draw.drawId);
    const reclaim = await test.reclaimPot(creator.wallet, state.pot!);
    await submit(reclaim.built, creator, { escrow: test, action: "ReclaimPot" });
    await expectPayout(reclaim.built, creator.address, draw.terms.potDeposit + draw.terms.seed);
    paidOut += draw.terms.potDeposit + draw.terms.seed;
    for (const shard of state.shards) {
      expect(shard.refunded).toBe(shard.sold);
      const close = await test.closeShard(creator.wallet, shard);
      await submit(close.built, creator, { escrow: test, action: "CloseShard" });
      await expectPayout(close.built, creator.address, draw.terms.shardDeposit);
      paidOut += draw.terms.shardDeposit;
    }

    // Everything paid in came back out, to the lovelace.
    const paidIn = draw.terms.potDeposit + draw.terms.seed + 2n * draw.terms.shardDeposit + 5n * PRICE;
    expect(paidOut).toBe(paidIn);
    const gone = await test.read(draw.drawId);
    expect([gone.pot, gone.shards.length, gone.orders.length]).toEqual([null, 0, 0]);
  }, LONG);

  it("E10 empty (120 s test instance): no tickets, seed and deposits return; one wallet in every role; cheapest single ticket", async () => {
    const { test } = shared;
    const solo = await actor("solo", "300");

    // An empty draw with a seed, and a draw at the minimum price with one
    // single-ticket order: the same wallet creates, buys, fills, receives
    // and refunds.
    const empty = await openDraw(test, solo, { saleMs: SHORT_SALE_MS, seed: 10n * ADA });
    const cheap = await openDraw(test, solo, { saleMs: SHORT_SALE_MS, ticketPrice: LIMITS.minTicketPrice });
    const order = await placeOrder(test, solo, cheap.terms, 1, {
      maxFillerFee: 0n,
      receiptLovelace: LIMITS.minReceiptLovelace,
    });
    expect(lovelaceOf(order.utxo)).toBe(LIMITS.minTicketPrice + LIMITS.minReceiptLovelace);
    const filled = await fillOn(test, solo, order, 0);

    await waitUntil(provider, test.refundsOpenAt(cheap.terms));
    const refund = await test.refund(
      solo.wallet,
      await receiptUtxo(test, solo, filled.receipt),
      await shardOf(test, cheap.drawId, 0),
    );
    await submit(refund.built, solo, { escrow: test, action: "Refund" });
    // The payout and the change share an address and stay separate outputs.
    expect(refund.built.outputs.filter((o) => o.address === solo.address).length).toBeGreaterThanOrEqual(2);
    await expectPayout(refund.built, solo.address, LIMITS.minTicketPrice);

    for (const draw of [empty, cheap]) {
      const state = await test.read(draw.drawId);
      const reclaim = await test.reclaimPot(solo.wallet, state.pot!);
      await submit(reclaim.built, solo, { escrow: test, action: "ReclaimPot" });
      await expectPayout(reclaim.built, solo.address, draw.terms.potDeposit + draw.terms.seed);
      for (const shard of state.shards) {
        const close = await test.closeShard(solo.wallet, shard);
        await submit(close.built, solo, { escrow: test, action: "CloseShard" });
        await expectPayout(close.built, solo.address, draw.terms.shardDeposit);
      }
      const gone = await test.read(draw.drawId);
      expect([gone.pot, gone.shards.length]).toEqual([null, 0]);
    }
  }, LONG);

  it("E11 seal (120 s test instance): root matches off-chain; exits work sealed and unsealed; seal unavailable once a shard is closed", async () => {
    const { test } = shared;
    const [creator, buyer, filler] = await Promise.all([actor("creator"), actor("buyer"), actor("filler")]);
    const sealedDraw = await openDraw(test, creator, { saleMs: SHORT_SALE_MS, seed: 3n * ADA });
    const unsealedDraw = await openDraw(test, creator, { saleMs: SHORT_SALE_MS });
    const o0 = await placeOrder(test, buyer, sealedDraw.terms, 2);
    const o1 = await placeOrder(test, buyer, sealedDraw.terms, 3);
    const f0 = await fillOn(test, filler, o0, 0);
    const f1 = await fillOn(test, filler, o1, 1);

    // Seal from the close: anyone (here the filler) records the root.
    await waitUntil(provider, sealedDraw.terms.closeTime + 1000);
    const before = await test.read(sealedDraw.drawId);
    const seal = await test.seal(filler.wallet, before.pot!, before.shards);
    await submit(seal.built, filler, { escrow: test, action: "Seal" });
    const pot = await labeledOutput(seal.built, "pot");
    const datum = decodeLotDatum(pot.output.plutusData!, 0);
    const offChain = transcriptRoot(
      magic,
      test.policyId,
      sealedDraw.drawId,
      before.shards.map((s) => ({ index: s.index, acc: s.acc, sold: s.sold })),
    );
    expect(datum).toMatchObject({ kind: "pot", sealed: { root: offChain, total: 5 } });
    expect(valueOf(pot.output.amount)).toEqual(valueOf(before.pot!.utxo.output.amount));

    // Exits on the sealed draw.
    await waitUntil(provider, test.refundsOpenAt(sealedDraw.terms));
    for (const [f, qty] of [
      [f0, 2n],
      [f1, 3n],
    ] as const) {
      const r = await test.refund(
        buyer.wallet,
        await receiptUtxo(test, buyer, f.receipt),
        await shardOf(test, sealedDraw.drawId, f.successor.index),
      );
      await submit(r.built, buyer, { escrow: test, action: "Refund" });
      await expectPayout(r.built, buyer.address, qty * PRICE);
    }
    const sealedState = await test.read(sealedDraw.drawId);
    expect(sealedState.pot!.sealed).not.toBeNull();
    const reclaimSealed = await test.reclaimPot(creator.wallet, sealedState.pot!);
    await submit(reclaimSealed.built, creator, { escrow: test, action: "ReclaimPot" });
    await expectPayout(reclaimSealed.built, creator.address, sealedDraw.terms.potDeposit + sealedDraw.terms.seed);
    for (const shard of sealedState.shards) {
      const close = await test.closeShard(creator.wallet, shard);
      await submit(close.built, creator, { escrow: test, action: "CloseShard" });
      await expectPayout(close.built, creator.address, sealedDraw.terms.shardDeposit);
    }

    // The unsealed draw: close shard 0, after which the seal is unavailable.
    const unsealed = await test.read(unsealedDraw.drawId);
    expect(unsealed.pot!.sealed).toBeNull();
    const close0 = await test.closeShard(creator.wallet, unsealed.shards[0]);
    await submit(close0.built, creator, { escrow: test, action: "CloseShard" });
    await expectPayout(close0.built, creator.address, unsealedDraw.terms.shardDeposit);
    const afterClose = await test.read(unsealedDraw.drawId);
    await expect(test.seal(filler.wallet, afterClose.pot!, afterClose.shards)).rejects.toThrow(/both shards/);
    const forced = await test.unevaluated().seal(filler.wallet, afterClose.pot!, unsealed.shards);
    await expectRejected(forced.built, BAD_INPUTS, "seal naming a closed shard");

    const reclaim = await test.reclaimPot(creator.wallet, afterClose.pot!);
    await submit(reclaim.built, creator, { escrow: test, action: "ReclaimPot" });
    await expectPayout(reclaim.built, creator.address, unsealedDraw.terms.potDeposit);
    const close1 = await test.closeShard(creator.wallet, afterClose.shards[0]);
    await submit(close1.built, creator, { escrow: test, action: "CloseShard" });
    await expectPayout(close1.built, creator.address, unsealedDraw.terms.shardDeposit);
  }, LONG);
});

describe("LotBill budgets", () => {
  it("E12 budget: every action within the ceiling, full transaction, all redeemers summed", () => {
    const ceiling = { steps: 3_000_000_000n, mem: 4_950_000n, bytes: 8192 };
    const actions = ["CreateDraw", "PlaceOrder", "Fill", "Cancel", "Seal", "Refund", "ReclaimPot", "CloseShard"];
    for (const action of actions) {
      expect(budgets.some((b) => b.action === action), `no ${action} recorded`).toBe(true);
    }
    for (const action of ["CreateDraw", "PlaceOrder", "Fill", "Cancel"]) {
      expect(budgets.some((b) => b.action === action && b.instance === "canonical"), `no canonical ${action}`).toBe(true);
    }
    const worst: Record<string, BudgetRecord> = {};
    for (const b of budgets) {
      expect(BigInt(b.steps), `${b.action} ${b.txHash} steps`).toBeLessThanOrEqual(ceiling.steps);
      expect(BigInt(b.mem), `${b.action} ${b.txHash} memory`).toBeLessThanOrEqual(ceiling.mem);
      expect(b.bytes, `${b.action} ${b.txHash} size`).toBeLessThanOrEqual(ceiling.bytes);
      const key = `${b.instance} ${b.action}`;
      const w = worst[key];
      if (w === undefined || BigInt(b.steps) > BigInt(w.steps) || b.bytes > w.bytes) worst[key] = b;
    }
    mkdirSync("build", { recursive: true });
    writeFileSync(
      "build/budgets.json",
      `${JSON.stringify(
        {
          evidence: "Devnet-observed: built by the off-chain builders, accepted by cardano-node in Yaci DevKit 0.12.0",
          ceiling: { steps: ceiling.steps.toString(), mem: ceiling.mem.toString(), bytes: ceiling.bytes },
          recorded: new Date().toISOString(),
          worst,
          all: budgets,
        },
        null,
        2,
      )}\n`,
    );
  });
});
