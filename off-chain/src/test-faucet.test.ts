import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { expect, it } from "vitest";
// @ts-expect-error plain ES module without type declarations
import { faucetTurn } from "./test-faucet.mjs";

it("serializes the local devnet faucet and releases a turn on failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lotbill-queue-"));
  const log: string[] = [];
  try {
    const first = faucetTurn(async () => {
      log.push("first");
      await wait(25);
      log.push("failed");
      throw Error("faucet");
    }, dir);
    const second = faucetTurn(async () => log.push("second"), dir);
    await expect(first).rejects.toThrow("faucet");
    await second;
    expect(log).toEqual(["first", "failed", "second"]);
    expect(readdirSync(dir)).toEqual([]);
  } finally { rmSync(dir, { recursive: true }); }
});
