// Standalone child keeps the throwaway pilot wallets and local transport in
// their own process. The assertion requires a fresh complete evidence file.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { expect, it } from "vitest";

loadDotenv({ path: "../.env", override: false });

it(
  "E40 Steel Draw pilot (local test ADA): signed factory through payout, all checkpoints within budget",
  async () => {
    const before = Date.now();
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "scripts/steel-draw-yaci/replay.mjs"],
      { timeout: 44 * 60_000, maxBuffer: 1_000_000 },
    );
    const report = stdout.match(/build\/steel-draw-node-\d+\.json\b/)?.[0];
    if (!report) throw Error("missing signed pilot replay report");
    const evidence = JSON.parse(readFileSync(report, "utf8"));
    expect(Date.parse(evidence.started)).toBeGreaterThanOrEqual(before);
    expect(evidence).toMatchObject({ complete: true, network: "isolated-yaci", magic: 42, domain: 1 });
    expect(evidence.result).toMatchObject({ winner: 0, prize: "8000000" });
    expect(evidence.result.expCount).toBeGreaterThan(0);
    expect(evidence.result.maxExponentMemory).toBeLessThanOrEqual(4_720_000);
    expect(evidence.result.maxExponentCpu).toBeLessThanOrEqual(2_820_000_000);
    expect(evidence.result.maxExponentBytes).toBeLessThanOrEqual(15_400);
    expect(
      evidence.log.map((r: { label: string }) => r.label).filter((label: string) => label !== "progress"),
    ).toEqual([
      "settings",
      "bootstrap",
      "carrier",
      "create",
      "order",
      "fill",
      "contribute",
      "merge",
      "begin",
      "settle",
      "sweep",
      "claim",
      "reclaim",
    ]);
    for (const row of evidence.log) {
      expect(row.verified).toBe(true);
      expect(row.depth).toBeGreaterThanOrEqual(3);
      expect(row.declaredMem).toBeLessThanOrEqual(4_950_000);
      expect(row.declaredCpu).toBeLessThanOrEqual(3_000_000_000);
    }
    console.log(report, evidence.result);
  },
  45 * 60_000,
);
