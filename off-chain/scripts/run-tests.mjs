// Runs the off-chain tests in one of two passes (spec/acceptance.md):
//
//   • no devnet (INDEXER_URL blank): the unit tests only. The devnet tests
//     (*.integration.test.ts, *.e2e.test.ts) are left out of the run, so they
//     never show up as skipped;
//   • a devnet (INDEXER_URL set, as the devnet component's `just test` sets
//     it): every test, with vitest's JSON report written to
//     build/vitest-devnet.json for the manifest checker
//     (scripts/check-manifest.mjs).
//
// INDEXER_URL is read from the environment, then from the shared ../.env.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";

import { config as loadDotenv } from "dotenv";

if (existsSync("../.env")) loadDotenv({ path: "../.env", override: false });
const devnet = (process.env.INDEXER_URL ?? "").trim() !== "";

const report = "build/vitest-devnet.json";
const args = devnet
  ? [
      "run",
      "--maxConcurrency=16",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${report}`,
    ]
  : ["run", "--exclude", "src/**/*.integration.test.ts", "--exclude", "src/**/*.e2e.test.ts"];

// npm test runs this file with node --test first. Vitest must not load it again.
args.push("--exclude", "scripts/hosted-review.test.mjs");

if (devnet) {
  mkdirSync("build", { recursive: true });
  rmSync(report, { force: true });
  console.log("Devnet pass: unit, integration and end-to-end tests.");
} else {
  console.log("Unit pass (no devnet): devnet tests run in the devnet phase of `just test`.");
}

const queue = devnet ? mkdtempSync(join(tmpdir(), "lotbill-test-faucet-")) : "";
try {
  const run = spawnSync("npx", ["vitest", ...args], {
    stdio: "inherit",
    env: { ...process.env, LOTBILL_TEST_FAUCET_DIR: queue },
  });
  process.exitCode = run.status ?? 1;
} finally {
  if (queue) rmSync(queue, { recursive: true, force: true });
}
