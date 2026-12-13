// TEST-ONLY, DEVNET-ONLY: the closed demo identity (spec/settle.md, section
// 12) judged by cardano-node inside Yaci DevKit: lotbill_demo applied with
// the one-shot demo_gate, a real ContractsLibrary Settings instance, two
// fixtures with distinct seeds, designated buyers who fund their own tickets,
// and a starter and cleaner outside the buyer set. It runs in the devnet
// phase of `just test` (or `just -f devnet/Justfile demo-replay`); without a
// devnet it fails, never skips. "Rejected" means the node's evaluator refused
// a built transaction that was never submitted.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain ES module without type declarations
import { runDemoReplay } from "./demo-replay.mjs";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
if (indexerUrl === "" || adminUrl === "") {
  throw new Error("The demo replay needs the local devnet (INDEXER_URL and YACI_ADMIN_URL). `just test` starts one.");
}
const ogmiosUrl = (process.env.OGMIOS_URL ?? "").trim() || "ws://localhost:1337";
const blueprint = "../blueprint/plutus.json";
if (!existsSync(blueprint)) throw new Error("No blueprint: build the on-chain component first.");

type Row = {
  label: string; by?: string; hash?: string; mem?: number; cpu?: number; bytes?: number; fee?: number;
  evalRejected?: boolean; outputs?: { address: string; lovelace: string }[];
};
let ev: {
  complete: boolean; log: Row[]; winner: number; verifySteps: number; scriptBytes: number;
  actors: Record<string, string>; funds: Record<string, number>; evaluator: string; funderBefore: string; sales: { holder: string; h: number; qty: number }[];
  payout: { holder: string; paid: string; proceeds: string; seed: string; creatorReserves: string };
  refund: { address: string; amount: string }; starter: { address: string; repaid: string };
};
const tx = (label: string) => {
  const row = ev.log.find((r) => r.label === label && r.hash);
  if (!row) throw new Error("no confirmed transaction " + label);
  return row;
};
const at = (label: string) => ev.log.findIndex((r) => r.label === label && r.hash);
const rejected = (label: string) => ev.log.some((r) => r.label === label && r.evalRejected);
const paidTo = (row: Row, address: string) => row.outputs!.filter((o) => o.address === address).map((o) => BigInt(o.lovelace));
const NAME = "demo (TEST-ONLY closed fixture, devnet parameters)";

describe("closed demo replay (TEST-ONLY lotbill_demo + demo_gate, T = 1024)", () => {
  beforeAll(async () => {
    try {
      ev = await runDemoReplay({
        indexerUrl,
        adminUrl,
        ogmiosUrl,
        blueprint,
        onRow: (r: Row) => console.log(JSON.stringify({ label: r.label, by: r.by, mem: r.mem, cpu: r.cpu, bytes: r.bytes, fee: r.fee, rejected: r.evalRejected })),
      });
    } catch (e) {
      const partial = (e as { evidence?: unknown }).evidence;
      if (partial) { mkdirSync("build", { recursive: true }); writeFileSync("build/demo-replay-failed.json", JSON.stringify(partial, null, 2)); }
      throw e;
    }
    mkdirSync("build", { recursive: true });
    writeFileSync(`build/demo-replay-${Date.now()}.json`, JSON.stringify(ev, null, 2));
  }, 50 * 60_000);

  it(`E21 ${NAME}: applied reference script deploys with at least 128 bytes to spare`, () => {
    expect(tx("reference").bytes!).toBeLessThanOrEqual(16_384 - 128);
  });

  it(`E22 ${NAME}: creation needs the one-shot gate and authentic unpaused Settings`, () => {
    for (const label of ["create-while-settings-paused", "create-without-gate-mint", "create-other-buyer-set"]) {
      expect(rejected(label), label).toBe(true);
    }
    expect(tx("timeout-create").by).toBe("creator");
    expect(tx("settle-create").by).toBe("creator");
  });

  it(`E23 ${NAME}: tickets are funded only by a designated buyer's own key inputs`, () => {
    expect(rejected("buy-by-non-buyer")).toBe(true);
    expect(rejected("buy-with-outsider-input")).toBe(true);
    const buys = ev.log.filter((r) => r.hash && r.label.includes("-buy-"));
    expect(buys.length).toBe(4);
    for (const r of buys) expect(["A", "B"]).toContain(r.by);
    for (const s of ev.sales) expect([ev.actors.A, ev.actors.B]).toContain(s.holder);
  });

  it(`E24 ${NAME}: a Settings pause blocks creation but not refund, close or reclaim`, () => {
    expect(at("settings-pause")).toBeLessThan(at("timeout-refund"));
    expect(at("timeout-reclaim")).toBeLessThan(at("settings-unpause"));
    expect(rejected("early-refund")).toBe(true);
    expect(rejected("short-refund")).toBe(true);
    expect(paidTo(tx("timeout-refund"), ev.refund.address)).toContain(5_000_000n);
    expect(tx("timeout-reclaim").outputs![0].lovelace).toBe("11000000");
  });

  it(`E25 ${NAME}: the winner, a designated buyer, is paid seed plus exact proceeds once`, () => {
    expect(ev.complete).toBe(true);
    const total = ev.sales.reduce((n, s) => n + s.qty, 0);
    expect([ev.actors.A, ev.actors.B]).toContain(ev.payout.holder);
    expect(paidTo(tx("claim"), ev.payout.holder)).toContain(3_000_000n + 5_000_000n * BigInt(total));
    for (const label of ["losing-claim", "diverted-prize", "short-prize", "claim-before-sweep", "reclaim-unclaimed-prize"]) {
      expect(rejected(label), label).toBe(true);
    }
    expect(ev.log.filter((r) => r.label === "settle" && r.hash)).toHaveLength(1);
    expect(rejected("begin-after-settle")).toBe(true);
    expect(rejected("refund-settled-pot")).toBe(true);
  });

  it(`E26 ${NAME}: proof, settlement and cleanup run from keys outside the buyer set; deposits return to starters`, () => {
    expect(tx("start").by).toBe("C");
    for (const label of ["settle", "sweep", "reclaim", "discard-after-settle", "discard-after-reclaim"]) expect(tx(label).by, label).toBe("D");
    for (const label of ["forged-done", "verify-token-other-anchor", "wrong-winner", "settle-deposit-to-operator", "discard-to-operator", "discard-short", "wrong-accumulator", "split-node-recreated-unsplit"]) {
      expect(rejected(label), label).toBe(true);
    }
    expect(paidTo(tx("settle"), ev.starter.address)).toContain(12_000_000n);
    expect(tx("discard-after-settle").outputs![0].lovelace).toBe("12000000");
    expect(tx("discard-after-reclaim").outputs![0].lovelace).toBe("12000000");
  });

  it(`E27 ${NAME}: reserves for one split; sweep returns them to the creator and moves exact proceeds`, () => {
    expect(ev.payout.creatorReserves).toBe("9000000");
    const sweep = tx("sweep");
    expect(paidTo(sweep, ev.actors.creator)).toContain(9_000_000n);
    expect(BigInt(sweep.outputs![0].lovelace)).toBe(8_000_000n + 3_000_000n + BigInt(ev.payout.proceeds));
    expect(paidTo(tx("reclaim"), ev.actors.creator)).toContain(8_000_000n);
  });

  it(`E29 ${NAME}: one funder transfer at the Preprod amounts funds the whole run; provider and node evaluations agree`, () => {
    const d = tx("distribute");
    expect(d.by).toBe("funder");
    for (const [role, n] of Object.entries(ev.funds)) {
      const paid = paidTo(d, ev.actors[role]);
      expect(paid.reduce((a, b) => a + b, 0n), role).toBe(BigInt(n) * 1_000_000n);
    }
    expect(ev.evaluator).toContain("cross-checked");
    expect(ev.complete).toBe(true);
  });

  it(`E28 ${NAME}: every transaction within the project ceilings`, () => {
    for (const r of ev.log.filter((x) => x.hash && x.bytes !== undefined)) {
      expect(r.mem!, r.label).toBeLessThanOrEqual(4_950_000);
      expect(r.cpu!, r.label).toBeLessThanOrEqual(3_000_000_000);
      expect(r.bytes!, r.label).toBeLessThanOrEqual(16_384);
    }
    expect(ev.verifySteps).toBeLessThanOrEqual(40);
  });
});
