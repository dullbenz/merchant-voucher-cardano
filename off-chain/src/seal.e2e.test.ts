// TEST ONLY. Exercise the same CLI as the service, with disposable Yaci funds.
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
// @ts-expect-error plain ES module without type declarations
import { runSettleReplay } from "./settle-replay.mjs";

type Row = { label: string; hash?: string; fee?: number; bytes?: number; before?: string; after?: string; restart?: string; idleScans?: number; evalRejected?: boolean };

it("E37 seal poller (local test ADA): contributes once across restarts, binds the draw and preserves payout and refund", async () => {
  const ev = await runSettleReplay({
    indexerUrl: process.env.INDEXER_URL,
    adminUrl: process.env.YACI_ADMIN_URL,
    ogmiosUrl: process.env.OGMIOS_URL || "ws://localhost:1337",
    blueprint: "../blueprint/plutus.json",
    seal: true,
    onRow: (r: Row) => console.log(JSON.stringify({ label: r.label, bytes: r.bytes, fee: r.fee, rejected: r.evalRejected })),
  });
  mkdirSync("build", { recursive: true });
  writeFileSync(`build/seal-replay-${Date.now()}.json`, JSON.stringify(ev, null, 2));
  const row = (label: string): Row => ev.log.find((r: Row) => r.label === label);
  expect(ev.complete).toBe(true);
  for (const label of ["timeout-app", "settle-app"]) {
    expect(row(label).before).not.toBe(row(label).after);
    expect(row(label).restart).toBe("confirmed");
    expect(row(label).fee).toBeLessThanOrEqual(1_500_000);
  }
  expect(row("timeout-app").idleScans).toBeGreaterThan(0);
  expect(ev.proof.withoutApp).toMatch(/^[0-9a-f]{64}$/);
  expect(ev.proof.digest).not.toBe(ev.proof.withoutApp);
  expect(row("participant").hash).toBeTruthy();
  for (const name of ["contribute-too-early", "contribute-too-late", "begin-omits-app", "refund-settled-pot"]) {
    expect(row(name).evalRejected).toBe(true);
  }
  expect(row("reference").bytes).toBeLessThanOrEqual(16_384);
  expect(row("timeout-refund").hash).toBeTruthy();
  expect(ev.refund.amount).toBe("5000000");
  expect(row("claim").hash).toBeTruthy();
  expect(ev.payout.paid).toBe("23000000");
}, 45 * 60_000);
