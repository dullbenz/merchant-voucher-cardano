// TEST-ONLY, DEVNET-ONLY: the bounded settle replay (spec/settle.md, "Bounded
// devnet replay") judged by cardano-node inside Yaci DevKit. It runs only in
// the devnet phase of `just test` (or `just -f devnet/Justfile settle-replay`);
// without a devnet it fails, never skips. The refund-only `lottery` validator
// is not involved.
//
// One replay (about 20 minutes, most of it waiting for the labelled 900 s
// deadline) produces the evidence; each test below checks one property of it.
// "Rejected" means the node's evaluator refused a built transaction that was
// never submitted.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain ES module without type declarations
import { runSettleReplay } from "./settle-replay.mjs";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
if (indexerUrl === "" || adminUrl === "") {
  throw new Error("The settle replay needs the local devnet (INDEXER_URL and YACI_ADMIN_URL). `just test` starts one.");
}
// Yaci DevKit serves Ogmios on 1337 beside its indexer.
const ogmiosUrl = (process.env.OGMIOS_URL ?? "").trim() || "ws://localhost:1337";
const blueprint = "../blueprint/plutus.json";
if (!existsSync(blueprint)) throw new Error("No blueprint: build the on-chain component first.");

type Row = {
  label: string; hash?: string; mem?: number; cpu?: number; bytes?: number; fee?: number;
  evalRejected?: boolean; phase?: string; outputs?: { address: string; lovelace: string }[];
};
let ev: {
  complete: boolean; log: Row[]; winner: number; verifySteps: number; scriptBytes: number;
  sales: { holder: string; h: number; qty: number }[];
  payout: { holder: string; paid: string; proceeds: string; seed: string; creatorReserves: string };
  refund: { address: string; amount: string }; starter: { address: string; repaid: string };
};
const tx = (label: string) => {
  const row = ev.log.find((r) => r.label === label && r.hash);
  if (!row) throw new Error("no confirmed transaction " + label);
  return row;
};
const rejected = (label: string) => ev.log.some((r) => r.label === label && r.evalRejected);
const paidTo = (row: Row, address: string) => row.outputs!.filter((o) => o.address === address).map((o) => BigInt(o.lovelace));

describe("settle replay (TEST-ONLY devnet validator, T = 1024, labelled 900 s deadline)", () => {
  beforeAll(async () => {
    try {
      ev = await runSettleReplay({
        indexerUrl,
        adminUrl,
        ogmiosUrl,
        blueprint,
        onRow: (r: Row) => console.log(JSON.stringify({ label: r.label, mem: r.mem, cpu: r.cpu, bytes: r.bytes, fee: r.fee, rejected: r.evalRejected })),
      });
    } catch (e) {
      const partial = (e as { evidence?: unknown }).evidence;
      if (partial) { mkdirSync("build", { recursive: true }); writeFileSync("build/settle-replay-failed.json", JSON.stringify(partial, null, 2)); }
      throw e;
    }
    mkdirSync("build", { recursive: true });
    writeFileSync(`build/settle-replay-${Date.now()}.json`, JSON.stringify(ev, null, 2));
  }, 45 * 60_000);

  it("E13 settle (TEST-ONLY 900 s devnet instance): reference script deploys within the transaction size limit", () => {
    expect(tx("reference").bytes!).toBeLessThanOrEqual(16_384);
  });

  it("E14 settle (TEST-ONLY 900 s devnet instance): winner is paid seed plus exact ticket proceeds, once", () => {
    expect(ev.complete).toBe(true);
    const total = ev.sales.reduce((n, s) => n + s.qty, 0);
    expect(ev.winner).toBeGreaterThanOrEqual(0);
    expect(ev.winner).toBeLessThan(total);
    expect(paidTo(tx("claim"), ev.payout.holder)).toContain(3_000_000n + 5_000_000n * BigInt(total));
    expect(BigInt(ev.payout.paid)).toBe(3_000_000n + 5_000_000n * BigInt(total));
    expect(rejected("losing-claim")).toBe(true);
    expect(rejected("diverted-prize")).toBe(true);
    expect(rejected("short-prize")).toBe(true);
    expect(rejected("claim-before-sweep")).toBe(true);
  });

  it("E15 settle (TEST-ONLY 900 s devnet instance): invalid proofs and transitions are rejected", () => {
    for (const label of [
      "forged-done", "verify-token-other-anchor", "bad-factor-1024", "skipped-counter-1024", "tampered-reduction",
      "early-done", "wrong-digit", "missing-table", "wrong-remainder", "checkpoint-starter-changed", "wrong-winner",
      "wrong-accumulator", "split-node-recreated-unsplit",
    ]) expect(rejected(label), label).toBe(true);
  });

  it("E16 settle (TEST-ONLY 900 s devnet instance): no second settlement or new verification after settling", () => {
    expect(ev.log.filter((r) => r.label === "settle" && r.hash)).toHaveLength(1);
    expect(rejected("begin-after-settle")).toBe(true);
    expect(rejected("refund-settled-pot")).toBe(true);
  });

  it("E17 settle (TEST-ONLY 900 s devnet instance): verify deposits return to their starters, never the operator", () => {
    expect(paidTo(tx("settle"), ev.starter.address)).toContain(12_000_000n);
    expect(rejected("settle-deposit-to-operator")).toBe(true);
    expect(rejected("discard-while-open")).toBe(true);
    expect(rejected("discard-to-operator")).toBe(true);
    expect(rejected("discard-short")).toBe(true);
    expect(tx("discard-after-settle").outputs![0].lovelace).toBe("12000000");
    expect(tx("discard-after-reclaim").outputs![0].lovelace).toBe("12000000");
  });

  it("E18 settle (TEST-ONLY 900 s devnet instance): sweep returns only creator reserves and moves exact proceeds into the prize", () => {
    expect(rejected("sweep-proceeds-to-creator")).toBe(true);
    expect(rejected("sweep-repeated-node")).toBe(true);
    expect(rejected("sweep-missing-node")).toBe(true);
    expect(rejected("reclaim-unclaimed-prize")).toBe(true);
    const sweep = tx("sweep");
    expect(sweep.outputs![1].lovelace).toBe(ev.payout.creatorReserves);
    expect(BigInt(sweep.outputs![0].lovelace)).toBe(8_000_000n + 3_000_000n + BigInt(ev.payout.proceeds));
    expect(tx("reclaim").outputs![0].lovelace).toBe("8000000");
  });

  it("E19 settle (TEST-ONLY 900 s devnet instance): timeout draw refunds the full ticket price after its deadline", () => {
    expect(rejected("early-refund")).toBe(true);
    expect(rejected("short-refund")).toBe(true);
    expect(paidTo(tx("timeout-refund"), ev.refund.address)).toContain(5_000_000n);
    expect(tx("timeout-reclaim").outputs![0].lovelace).toBe("11000000");
  });

  it("E20 settle (TEST-ONLY 900 s devnet instance): every transaction within the project ceilings", () => {
    for (const r of ev.log.filter((x) => x.hash)) {
      expect(r.mem!, r.label).toBeLessThanOrEqual(4_950_000);
      expect(r.cpu!, r.label).toBeLessThanOrEqual(3_000_000_000);
      expect(r.bytes!, r.label).toBeLessThanOrEqual(16_384);
    }
    expect(ev.verifySteps).toBeLessThanOrEqual(40);
  });
});
