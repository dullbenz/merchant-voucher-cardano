// TEST-ONLY, DEVNET-ONLY: stop and resume of the closed demo (spec/settle.md,
// section 12.10), matching the Preprod run of 9eb1afc. The run stops right
// after A's refund-fixture buy; it resumes only after that fixture's sale has
// closed, on the same identity, reconstructed from chain data. Runs in the
// devnet phase of `just test`; without a devnet it fails, never skips.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config as loadDotenv } from "dotenv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain ES module without type declarations
import { runDemoReplay, RESUME_POINT } from "./demo-replay.mjs";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
if (indexerUrl === "" || adminUrl === "") throw new Error("The resume replay needs the local devnet. `just test` starts one.");
const ogmiosUrl = (process.env.OGMIOS_URL ?? "").trim() || "ws://localhost:1337";
const blueprint = "../blueprint/plutus.json";
if (!existsSync(blueprint)) throw new Error("No blueprint: build the on-chain component first.");

type Row = { label: string; by?: string; hash?: string; mem?: number; cpu?: number; bytes?: number; evalRejected?: boolean; notRun?: string; on?: string; resumed?: boolean; outputs?: { address: string; lovelace: string }[] };
type Ev = {
  complete: boolean; stoppedAfter?: string; log: Row[]; policy: string; gate: string; actors: Record<string, string>;
  refundFixture?: { close: string; refundOpens: string }; preflight?: Record<string, unknown>;
  payout: { holder: string; paid: string }; refund: { address: string; amount: string };
};
const NAME = "demo resume (TEST-ONLY closed fixture, devnet parameters)";
const keysDir = mkdtempSync(join(tmpdir(), "lotbill-resume-keys-"));
const base = { indexerUrl, adminUrl, ogmiosUrl, blueprint, keysDir, onRow: (r: Row) => console.log("resume " + JSON.stringify({ label: r.label, by: r.by, rejected: r.evalRejected, notRun: r.notRun ? true : undefined })) };
let stopped: Ev, pre: Ev, resumed: Ev;
const guards: Record<string, string> = {};
let duplicate: { error: string; submitted: number };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("closed demo stop and resume (TEST-ONLY, devnet)", () => {
  beforeAll(async () => {
    try {
      stopped = await runDemoReplay({ ...base, stopAfter: "timeout-buy-1-A" });
      // Resume only once the refund fixture's sale has closed (devnet: 30 s).
      await wait(45_000);
      pre = await runDemoReplay({ ...base, resume: stopped, preflight: true });
      for (const [name, ev] of Object.entries({
        "tampered-policy": { ...stopped, policy: "00".repeat(28) },
        "other-actor": { ...stopped, actors: { ...stopped.actors, A: stopped.actors.B } },
        "swapped-seeds": { ...stopped, seeds: { refund: (stopped as unknown as { seeds: { settle: string } }).seeds.settle, settle: (stopped as unknown as { seeds: { refund: string } }).seeds.refund } },
      })) {
        guards[name] = await runDemoReplay({ ...base, resume: ev }).then(() => "accepted", (e: Error) => e.message);
      }
      resumed = await runDemoReplay({ ...base, resume: stopped });
      duplicate = await runDemoReplay({ ...base, resume: stopped }).then(
        () => ({ error: "accepted", submitted: -1 }),
        (e: Error & { evidence?: Ev }) => ({ error: e.message, submitted: (e.evidence?.log ?? []).filter((r) => r.hash && !r.resumed).length }),
      );
    } catch (e) {
      const partial = (e as { evidence?: unknown }).evidence;
      if (partial) { mkdirSync("build", { recursive: true }); writeFileSync("build/demo-resume-failed.json", JSON.stringify(partial, null, 2)); }
      throw e;
    }
    mkdirSync("build", { recursive: true });
    writeFileSync(`build/demo-resume-${Date.now()}.json`, JSON.stringify({ stopped, pre, guards, resumed, duplicate }, null, 2));
  }, 55 * 60_000);
  afterAll(() => rmSync(keysDir, { recursive: true, force: true }));

  it(`E30 ${NAME}: the run stops right after A's buy, at the supported stop point`, () => {
    expect(stopped.stoppedAfter).toBe("timeout-buy-1-A");
    expect(stopped.log.filter((r) => r.hash).map((r) => r.label)).toEqual(RESUME_POINT);
  });

  it(`E31 ${NAME}: read-only preflight after the sale closed reconstructs the state and evaluates the next steps`, () => {
    expect(pre.complete).toBe(false);
    expect(pre.log.filter((r) => r.hash && !r.resumed)).toHaveLength(0);
    expect(pre.policy).toBe(stopped.policy);
    expect(pre.preflight?.settleCreate).toMatchObject({ evaluated: "accepted" });
    expect(Object.values(pre.preflight?.negativeControl as Record<string, string>)[0]).toMatch(/rejected by the validator/);
  });

  it(`E32 ${NAME}: tampered or mismatched evidence is refused before any transaction`, () => {
    expect(guards["tampered-policy"]).toMatch(/resume: the applied scripts differ/);
    expect(guards["other-actor"]).toMatch(/resume: actor A differs/);
    expect(guards["swapped-seeds"]).toMatch(/resume: /);
  });

  it(`E33 ${NAME}: the resumed run completes on the same identity with no new distribution, Settings, seeds or reference`, () => {
    expect(resumed.complete).toBe(true);
    expect([resumed.policy, resumed.gate]).toEqual([stopped.policy, stopped.gate]);
    const fresh = resumed.log.filter((r) => r.hash && !r.resumed).map((r) => r.label);
    for (const label of RESUME_POINT) expect(fresh, label).not.toContain(label);
    expect(fresh).not.toContain("settings-launch");
    expect(fresh).toEqual(expect.arrayContaining(["timeout-refund", "timeout-close", "timeout-reclaim", "settle-create", "settle", "sweep", "claim"]));
    expect(BigInt(resumed.payout.paid)).toBe(3_000_000n + 5_000_000n * 4n);
    expect(resumed.refund.amount).toBe("5000000");
  });

  it(`E34 ${NAME}: time-barred refund-fixture checks are recorded as not run; the buyer gate is checked on the settle fixture's open sale`, () => {
    for (const label of ["buy-by-non-buyer", "buy-with-outsider-input"]) {
      expect(resumed.log.find((r) => r.label === label && r.notRun)?.notRun, label).toMatch(/time-barred on the refund fixture/);
      expect(resumed.log.find((r) => r.label === label && r.evalRejected)?.on, label).toBe("settle");
    }
    expect(resumed.log.find((r) => r.label === "early-refund")?.notRun).toMatch(/time-barred/);
    expect(resumed.log.some((r) => r.label === "short-refund" && r.evalRejected)).toBe(true);
  });

  it(`E35 ${NAME}: a duplicate resume of the same stopped run is refused and submits nothing`, () => {
    expect(duplicate.error).toMatch(/resume: /);
    expect(duplicate.submitted).toBe(0);
  });

  it(`E36 ${NAME}: every resumed transaction within the project ceilings`, () => {
    for (const r of resumed.log.filter((x) => x.hash && x.bytes !== undefined)) {
      expect(r.mem!, r.label).toBeLessThanOrEqual(4_950_000);
      expect(r.cpu!, r.label).toBeLessThanOrEqual(3_000_000_000);
      expect(r.bytes!, r.label).toBeLessThanOrEqual(16_384);
    }
  });
});
