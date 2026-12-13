// TEST ONLY. Exercise the same CLI as the service, with disposable Yaci funds.
import { mkdirSync, writeFileSync } from "node:fs";
import { blake2b } from "@meshsdk/core-cst";
import { beforeAll, expect, it } from "vitest";
// @ts-expect-error plain ES module without type declarations
import { runSettleReplay } from "./settle-replay.mjs";

type Row = { label: string; hash?: string; fee?: number; bytes?: number; before?: string; after?: string; restart?: string; idleScans?: number; evalRejected?: boolean };

let ev: Awaited<ReturnType<typeof runSettleReplay>>;
const row = (label: string): Row => ev.log.find((r: Row) => r.label === label);

beforeAll(async () => {
  ev = await runSettleReplay({
    indexerUrl: process.env.INDEXER_URL,
    adminUrl: process.env.YACI_ADMIN_URL,
    ogmiosUrl: process.env.OGMIOS_URL || "ws://localhost:1337",
    blueprint: "../blueprint/plutus.json",
    seal: true,
    onRow: (r: Row) => console.log(JSON.stringify({ label: r.label, bytes: r.bytes, fee: r.fee, rejected: r.evalRejected })),
  });
  mkdirSync("build", { recursive: true });
  writeFileSync(`build/seal-replay-${Date.now()}.json`, JSON.stringify(ev, null, 2));
}, 45 * 60_000);

it("E37 seal poller (local test ADA): contributes once across restarts, binds the draw and preserves payout and refund", () => {
  expect(ev.complete).toBe(true);
  for (const label of ["timeout-app", "settle-app"]) {
    expect(row(label).before).not.toBe(row(label).after);
    expect(row(label).restart).toBe("confirmed");
    expect(row(label).fee).toBeLessThanOrEqual(1_500_000);
  }
  for (const label of ["timeout-app", "participant", "settle-app"]) {
    const slots = ev.sealSlots[label];
    expect(slots.hash).toBe(row(label).hash);
    expect(slots.lower).toBe(slots.closeSlot);
    expect(slots.upper).toBe(slots.closeSlot + 30);
    expect(slots.included).toBeGreaterThanOrEqual(slots.lower);
    expect(slots.included).toBeLessThan(slots.upper);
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
});

// Independently serialize the two real child summaries and the root before
// and after the app transaction. Only the accumulator is different.
function transcript(acc: string) {
  const { draw, sold, children } = ev.binding;
  const be4 = (n: number) => n.toString(16).padStart(8, "0");
  const hash = (domain: string, body: string) => blake2b.hash(Buffer.from(domain).toString("hex") + body, 32);
  const parts = children.map((c: { digest: string; sold: number }) => c.digest + be4(c.sold)).join("");
  const root = hash("LOTBILL/v2/node", "0001" + acc + be4(sold) + parts);
  return hash("LOTBILL/v2/transcript", be4(42) + ev.policy + draw + root + be4(ev.proof.total));
}

it("E38 seal (local test ADA): the updated frozen transcript verifies and settles on chain", () => {
  expect(transcript(row("settle-app").after!)).toBe(ev.proof.digest);
  for (const action of ["settle-merge-1", "start", "settle", "claim"]) expect(row(action).hash).toBeTruthy();
  expect(ev.verifySteps).toBeGreaterThan(0);
});

it("E39 seal (local test ADA): a proof computed for the pre-app transcript is rejected at Begin", () => {
  expect(ev.oldProof.root).toBe(transcript(row("settle-app").before!));
  expect(ev.oldProof.root).not.toBe(ev.proof.digest);
  expect(ev.oldProof.d).not.toBe(ev.proof.d);
  expect(ev.oldProof.y).not.toEqual(ev.proof.y);
  expect(row("begin-old-proof").evalRejected).toBe(true);
});
