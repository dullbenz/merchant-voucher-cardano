// Unit tests of the demo runner's network-free parts: the evaluation parser
// shared by Preprod (Blockfrost) and devnet (Yaci), and the Preprod go guard.
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ES module without type declarations
import { parseEvaluation, ScriptRejected, runDemoReplay, FUNDS, FUNDER_MIN } from "./demo-replay.mjs";

const v5 = (result: unknown) => ({ type: "jsonwsp/response", version: "1.0", servicename: "ogmios", methodname: "EvaluateTx", result });

describe("demo runner (closed TEST-ADA demo)", () => {
  it("parses a Blockfrost evaluation result into per-redeemer budgets", () => {
    const r = parseEvaluation(JSON.stringify(v5({ EvaluationResult: { "spend:0": { memory: 10, steps: 20 }, "mint:0": { memory: 1, steps: 2 } } })));
    expect(r).toEqual([{ memory: 10, steps: 20 }, { memory: 1, steps: 2 }]);
  });

  it("reads Yaci's wrapped answer the same way", () => {
    const wrapped = { status_code: 400, error: "Bad Request", message: JSON.stringify(v5({ EvaluationFailure: { ScriptFailures: { "spend:0": [{ validatorFailed: { error: "x", traces: [] } }] } } })) };
    expect(() => parseEvaluation(JSON.stringify(wrapped))).toThrow(ScriptRejected);
  });

  it("reads a v6 validator failure (3010 of 3012s) as a rejection, and other v6 errors not", () => {
    const v6 = (code: number) => ({ status_code: 400, message: JSON.stringify({ code: 3010, message: "Some scripts…", data: [{ validator: { index: 0, purpose: "mint" }, error: { code, message: "…" } }] }) });
    expect(() => parseEvaluation(JSON.stringify(v6(3012)))).toThrow(ScriptRejected);
    expect(() => parseEvaluation(JSON.stringify(v6(3011)))).not.toThrow(ScriptRejected);
  });

  it("does not count a malformed transaction or a missing input as a validator rejection", () => {
    const malformed = v5({ EvaluationFailure: { code: -32602, message: "Invalid transaction" } });
    expect(() => parseEvaluation(JSON.stringify(malformed))).toThrow(Error);
    expect(() => parseEvaluation(JSON.stringify(malformed))).not.toThrow(ScriptRejected);
    const unknown = v5({ EvaluationFailure: { ScriptFailures: { "spend:0": [{ unknownInputReferencedByRedeemer: {} }] } } });
    expect(() => parseEvaluation(JSON.stringify(unknown))).not.toThrow(ScriptRejected);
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
