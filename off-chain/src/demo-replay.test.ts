// Unit tests of the demo runner's network-free parts: the evaluation parser
// shared by Preprod (Blockfrost) and devnet (Yaci), and the Preprod go guard.
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ES module without type declarations
import { parseEvaluation, ScriptRejected, runDemoReplay, FUNDS, FUNDER_MIN } from "./demo-replay.mjs";

const rpc = (x: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", method: "evaluateTransaction", ...x });
const budget = (purpose: string, memory: number, cpu: number) => ({ validator: { index: 0, purpose }, budget: { memory, cpu } });
const failure = (...codes: number[]) => ({ code: 3010, message: "Some scripts…", data: codes.map((code) => ({ validator: { index: 0, purpose: "mint" }, error: { code } })) });

describe("demo runner (closed TEST-ADA demo)", () => {
  it("v6 success: per-redeemer positive budgets, in order", () => {
    expect(parseEvaluation(rpc({ result: [budget("spend", 10, 20), budget("mint", 1, 2)] }))).toEqual([{ memory: 10, steps: 20 }, { memory: 1, steps: 2 }]);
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

  it("funding bound: one funder transfer covers every actor with a margin", () => {
    expect(Object.keys(FUNDS).sort()).toEqual(["A", "B", "C", "D", "creator", "platform"]);
    expect(FUNDER_MIN).toBe(330);
  });
});
