// Unit tests of the demo runner's network-free parts: the evaluation parser
// shared by Preprod (Blockfrost) and devnet (Yaci), and the Preprod go guard.
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ES module without type declarations
import { parseEvaluation, ScriptRejected, runDemoReplay, FUNDS, FUNDER_MIN, checkResumeEvidence, RESUME_POINT, verifierFeeHeadroom } from "./demo-replay.mjs";

const rpc = (x: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", method: "evaluateTransaction", ...x });
const budget = (purpose: string, memory: number, cpu: number) => ({ validator: { index: 0, purpose }, budget: { memory, cpu } });
const failure = (...codes: number[]) => ({ code: 3010, message: "Some scripts…", data: codes.map((code) => ({ validator: { index: 0, purpose: "mint" }, error: { code } })) });

describe("demo runner (closed TEST-ADA demo)", () => {
  it("v6 success: per-redeemer positive budgets, in order", () => {
    expect(parseEvaluation(rpc({ result: [budget("spend", 10, 20), budget("mint", 1, 2)] }))).toEqual([{ memory: 10, steps: 20 }, { memory: 1, steps: 2 }]);
  });

  it("the Preprod provider's success answer, captured 2026-12-13: a bare list", () => {
    const captured = '[{"validator":{"index":0,"purpose":"mint"},"budget":{"memory":307089,"cpu":116161914}},{"validator":{"index":1,"purpose":"mint"},"budget":{"memory":404348,"cpu":163769683}}]';
    expect(parseEvaluation(captured)).toEqual([{ memory: 307089, steps: 116161914 }, { memory: 404348, steps: 163769683 }]);
  });

  it("the Preprod provider's validator failure, captured 2026-12-13: JSON-RPC 3010 of 3012", () => {
    const captured = JSON.stringify({ jsonrpc: "2.0", method: "evaluateTransaction", error: { code: 3010, message: "Some scripts of the transactions terminated with error(s).", data: [{ validator: { index: 0, purpose: "mint" }, error: { code: 3012, message: "Some of the scripts failed…", data: { validationError: "An error has occurred", traces: [] } } }] } });
    expect(() => parseEvaluation(captured)).toThrow(ScriptRejected);
  });

  it("v6 rejection only when every entry is a validator failure (3012)", () => {
    expect(() => parseEvaluation(rpc({ error: failure(3012) }))).toThrow(ScriptRejected);
    expect(() => parseEvaluation(rpc({ error: failure(3012, 3012) }))).toThrow(ScriptRejected);
    for (const bad of [failure(3011), failure(3012, 3011), failure()]) {
      expect(() => parseEvaluation(rpc({ error: bad }))).toThrow(Error);
      expect(() => parseEvaluation(rpc({ error: bad }))).not.toThrow(ScriptRejected);
    }
  });

  it("no validator decision from malformed, phase-one, empty v5 or unknown answers", () => {
    const cases = [
      rpc({ error: { code: -32602, message: "Invalid transaction" } }),
      rpc({ error: { code: 3117, message: "unknown inputs" } }),
      JSON.stringify({ type: "jsonwsp/response", result: { EvaluationFailure: { ScriptFailures: {} } } }),
      JSON.stringify({ type: "jsonwsp/fault", fault: { code: "client", string: "Deserialisation failure" } }),
      rpc({ result: [] }),
      rpc({ result: [budget("spend", 0, 5)] }),
      rpc({ result: [budget("spend", 5, -1)] }),
      "<html>502</html>",
    ];
    for (const c of cases) {
      expect(() => parseEvaluation(c), c).toThrow(Error);
      expect(() => parseEvaluation(c), c).not.toThrow(ScriptRejected);
    }
  });

  it("strict mode ignores Yaci's wrapper and legacy success; devnet (legacy) reads both", () => {
    const wrapped = JSON.stringify({ status_code: 400, message: JSON.stringify(failure(3012)) });
    const legacy = JSON.stringify({ type: "jsonwsp/response", result: { EvaluationResult: { "spend:0": { memory: 3, steps: 4 } } } });
    expect(() => parseEvaluation(wrapped)).not.toThrow(ScriptRejected);
    expect(() => parseEvaluation(legacy)).toThrow(/no validator decision/);
    expect(() => parseEvaluation(wrapped, { legacy: true })).toThrow(ScriptRejected);
    expect(parseEvaluation(legacy, { legacy: true })).toEqual([{ memory: 3, steps: 4 }]);
  });

  it("refuses Preprod without the explicit C2 go token, before any network call", async () => {
    await expect(runDemoReplay({ mode: "preprod", blueprint: "/nonexistent", preprod: { url: "https://example.invalid", keysDir: "/nonexistent" } })).rejects.toThrow(/C2 go/);
    await expect(runDemoReplay({ mode: "mainnet", blueprint: "/nonexistent" })).rejects.toThrow(/devnet or preprod/);
  });

  it("resume accepts only evidence ending exactly at the supported stop point", () => {
    const rows = RESUME_POINT.map((label: string, i: number) => ({ label, hash: String(i).repeat(64) }));
    const ok = {
      log: [...rows, { label: "buy-by-non-buyer" }], policy: "ab".repeat(28), gate: "cd".repeat(28), creator: "ef".repeat(28),
      settings: { policy: "01".repeat(28), name: "" }, seeds: { refund: "a".repeat(64) + "#0", settle: "a".repeat(64) + "#1" },
      buyers: ["1".repeat(56), "2".repeat(56)], actors: Object.fromEntries(["funder", "platform", "creator", "A", "B", "C", "D"].map((r) => [r, "addr_test1" + r])),
    };
    expect(checkResumeEvidence(ok)).toEqual(RESUME_POINT);
    const bad = [
      { ...ok, log: rows.slice(0, -1) },                                          // stopped earlier
      { ...ok, log: [...rows, { label: "settings-pause", hash: "f".repeat(64) }] }, // went further: a duplicate resume
      { ...ok, complete: true },
      { ...ok, policy: "zz" },
      { ...ok, seeds: { refund: "a".repeat(64) + "#0", settle: "b".repeat(64) + "#1" } },
      { ...ok, buyers: ["1".repeat(56)] },
      { ...ok, actors: { ...ok.actors, D: undefined } },
    ];
    for (const ev of bad) expect(() => checkResumeEvidence(ev)).toThrow(/resume/);
  });

  it("preflight needs the stopped run's evidence and never needs the go token", async () => {
    await expect(runDemoReplay({ mode: "preprod", blueprint: "/nonexistent", preflight: true, preprod: { url: "https://example.invalid", keysDir: "/x" } })).rejects.toThrow(/preflight needs/);
  });

  it("the Preprod CLI refuses to start while a lock exists (no second run on uncertainty)", async () => {
    const { mkdtempSync, writeFileSync, mkdirSync, chmodSync } = await import("node:fs");
    const { spawnSync } = await import("node:child_process");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "lotbill-lock-"));
    chmodSync(dir, 0o700);
    const envFile = join(dir, "provider.env");
    writeFileSync(envFile, "CARDANO_NETWORK=preprod\nDEMETER_API_KEY=notreal\n", { mode: 0o600 });
    const keys = join(dir, "keys");
    mkdirSync(keys, { mode: 0o700 });
    const evFile = join(dir, "ev.json");
    writeFileSync(evFile, "{}");
    const lockFile = join(dir, "run.lock");
    writeFileSync(lockFile, "");
    const run = spawnSync("npx", ["tsx", "src/demo-preprod.mjs", "resume"], {
      encoding: "utf8",
      env: { ...process.env, LOTBILL_PROVIDER_ENV: envFile, LOTBILL_PREPROD_KEYS: keys, LOTBILL_RESUME_EVIDENCE: evFile, LOTBILL_RUN_LOCK: lockFile, LOTBILL_PREPROD_GO: "x" },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/lock/);
  }, 60_000);

  it("devnet verifier headroom covers a full-length verification, not just the transcripts seen", () => {
    // Fee parameters shared by Preprod and the devnet (spec/settle.md, section 12.8).
    const pp = { minFeeA: 44, minFeeB: 155381, priceMem: 0.0577, priceStep: 0.0000721, minFeeRefScriptCostPerByte: 15 };
    const h = verifierFeeHeadroom(pp);
    // Per step: 155,381 + 44 x 15,400 + 0.0577 x 4,814,400 + 0.0000721 x 2,876,400,000 + 15 x 16,384.
    expect(h).toBe(Math.ceil((40 * (155381 + 677600 + 277791 + 207389 + 245760)) / 1e6));
    expect(h).toBe(63);
    // The failed strict replay of 6752c5e: 28 steps, D paid 31.9 tADA in fees in all and
    // fell 0.71 tADA short. The headroom alone exceeds 40 steps at the dearest step fee seen (1.39).
    expect(h).toBeGreaterThan(31.9 + 0.72);
    expect(h).toBeGreaterThan(40 * 1.39);
    expect(() => verifierFeeHeadroom({ ...pp, priceMem: undefined })).toThrow(/priceMem/);
  });

  it("funding bound: one funder transfer covers every actor with a margin", () => {
    expect(Object.keys(FUNDS).sort()).toEqual(["A", "B", "C", "D", "creator", "platform"]);
    expect(FUNDER_MIN).toBe(330);
  });
});
