// Offline regression for the exponent-step fallback of the local devnet test
// replays (src/exp-steps.mjs). The proof is the devnet transcript whose
// replay stopped with "no feasible chunk" (strict run of cd52d72, 2026-12-13):
// its fixed 34-operation chunk at bits 220..197 measured about 4.72-4.73 M
// memory against the 4.72 M guard. Budgets here come from a deterministic
// model, not from a node; the prover's chunks are real.
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore: plain ESM module without type declarations
import { runExpSteps, proverSplit, checkSplit, overGuard } from "./exp-steps.mjs";

const vdf = resolve(dirname(fileURLToPath(import.meta.url)), "../vdf");
const prover = resolve(vdf, "exponent.py");
const GUARD = { mem: 4720000, cpu: 2820000000, bytes: 15400 };
const PROOF = {
  iterations: 1024,
  d: "-111912063061084180412456643594392908393379994101197495086503232002026479924761131448669870950645607023881585344982462508723378348784990253891194215700403099994617598072459317821535513487894972987852434703375930880622712928818595174549241030019223746095243787807931451045574865691639598639821415190169386411831",
  ell: "22658200710089322040871191757344859163348546270512779790102871214353391789373707",
  y: [
    "2522320863103272718391624801607797444151716834338926609608440900112983764670542896797385244971651751376771991717013074587690189693867220777563132332783257",
    "647930172443840791828513683972067905032897265302787284023556281821307872276557704118554917394542748184846652309103143307869288685352612674642846089303997",
  ],
  pi: [
    "4958797051321859339701046979166858170702579011311645336758059741987526251090531302676847181265054702241625465954807745631878214622483934834103685679252508",
    "735602253034995274809982005056210476270560820061190234156997258920312556278638499281805238079166438147310741681840500324854106144254411994605853578205803",
  ],
};

type Chunk = { start: any[]; out: any[]; ops: unknown[]; codes: number[] };

function greedy(): Chunk[] {
  const code = "import json,sys; sys.path.insert(0,sys.argv[1]); from exponent import chunks; print(json.dumps(chunks(json.load(sys.stdin),34)))";
  const run = spawnSync("python3", ["-B", "-c", code, vdf], { input: JSON.stringify(PROOF), encoding: "utf8", maxBuffer: 4000000 });
  if (run.status !== 0) throw Error(run.stderr);
  return JSON.parse(run.stdout);
}
const chunks = greedy();
const bits = (c: Chunk) => [c.start[1], c.out[1]];
const fits = { mem: 2000000, cpu: 1000000000, size: 12000 };

// Commits in order and checks the result covers 264..-1 with every digit once.
async function replay(measure: (c: Chunk) => any, split = proverSplit(prover, PROOF)) {
  const committed: Chunk[] = [], notes: any[] = [];
  const done = runExpSteps(chunks, { guard: GUARD, measure, split, commit: async (c: Chunk) => { committed.push(c); }, note: (r: any) => notes.push(r) });
  return { done, committed, notes };
}
function covers(committed: Chunk[]) {
  expect(committed[0].start).toEqual(chunks[0].start);
  expect(committed.at(-1)!.out).toEqual(chunks.at(-1)!.out);
  for (let i = 1; i < committed.length; i++) expect(committed[i].start).toEqual(committed[i - 1].out);
  expect(committed.flatMap(c => c.codes)).toEqual(chunks.flatMap(c => c.codes));
}

describe("exponent steps of the local test replays (TEST-ONLY)", () => {
  it("the prover's greedy 34-operation packing is unchanged", () => {
    expect(chunks.map(bits)).toEqual([[264, 243], [243, 220], [220, 197], [197, 175], [175, 152], [152, 129], [129, 107], [107, 83], [83, 60], [60, 37], [37, 13], [13, -1]]);
    expect(chunks.every(c => c.ops.length <= 34)).toBe(true);
    const digest = createHash("sha256").update(JSON.stringify(chunks)).digest("hex");
    expect(digest).toBe("16e6677ff5a73831c07ab72deeb9d9b2bc0a41069a95007054b725b365c8afa0");
  });

  it("ordinary: every chunk fits, so the packing is kept and nothing is split", async () => {
    const split = vi.fn();
    const { done, committed, notes } = await replay(() => fits, split);
    await done;
    expect(committed).toEqual(chunks);
    expect(notes).toEqual([]);
    expect(split).not.toHaveBeenCalled();
  });

  it("split: the over-budget chunk 220..197 is halved in order, with full coverage and the exact result", async () => {
    const over = { mem: 4725000, cpu: 1740000000, size: 13600 };
    const { done, committed, notes } = await replay(c => (bits(c).join() === "220,197" ? over : fits));
    await done;
    expect(committed.map(bits)).toEqual([[264, 243], [243, 220], [220, 208], [208, 197], [197, 175], [175, 152], [152, 129], [129, 107], [107, 83], [83, 60], [60, 37], [37, 13], [13, -1]]);
    covers(committed);
    expect(notes).toEqual([{ bits: [220, 197], digits: 23, ops: 34, mem: 4725000, cpu: 1740000000, size: 13600, reason: "memory 4725000 > 4720000", outcome: "split", into: [[220, 208], [208, 197]] }]);
  });

  it("split: the first chunk (with the table operations) and the last (ending at y) split exactly", async () => {
    const over = { mem: 4800000, cpu: 1, size: 1 };
    const { done, committed, notes } = await replay(c => (["264,243", "13,-1"].includes(bits(c).join()) ? over : fits));
    await done;
    expect(committed.length).toBe(14);
    covers(committed);
    expect(committed[0].ops.length - committed[0].codes.length).toBeGreaterThanOrEqual(2);
    expect(notes.map(n => n.into)).toEqual([[[264, 253], [253, 243]], [[13, 6], [6, -1]]]);
  });

  it("irreducible: a one-digit chunk over the guard fails with its bit range, units and reason", async () => {
    const over = { mem: 4900000, cpu: 2000000000, size: 15500 };
    const { done, committed, notes } = await replay(c => (c.start[1] >= 219 && c.out[1] < 219 ? over : fits));
    await expect(done).rejects.toThrow("no feasible chunk: exponent bits 219..218 (1 digit, 1 operation): memory 4900000 > 4720000, size 15500 > 15400; one digit cannot be split");
    expect(notes.at(-1)).toMatchObject({ bits: [219, 218], digits: 1, outcome: "irreducible", mem: 4900000, cpu: 2000000000, size: 15500 });
    expect(notes.slice(0, -1).every(n => n.outcome === "split")).toBe(true);
    // Everything committed before the failure is an exact, ordered prefix.
    expect(committed.at(-1)!.out[1]).toBe(219);
    expect(committed.flatMap(c => c.codes)).toEqual(chunks.flatMap(c => c.codes).slice(0, 264 - 219));
  });

  it("other errors are not retried and nothing is split", async () => {
    const split = vi.fn();
    const { done, committed } = await replay(c => { if (bits(c).join() === "220,197") throw Error("evaluation: malformed budget"); return fits; }, split);
    await expect(done).rejects.toThrow("evaluation: malformed budget");
    expect(split).not.toHaveBeenCalled();
    expect(committed.length).toBe(2);
  });

  it("without a split (outside the devnet) an over-budget chunk still fails closed", async () => {
    const { done, notes } = await replay(c => (bits(c).join() === "220,197" ? { mem: 4725000, cpu: 1, size: 1 } : fits), null as any);
    await expect(done).rejects.toThrow("no feasible chunk: exponent bits 220..197 (23 digits, 34 operations): memory 4725000 > 4720000");
    expect(notes).toMatchObject([{ bits: [220, 197], outcome: "not split" }]);
  });

  it("a split that drops or reorders digits is refused", () => {
    const c = chunks[2];
    const parts = proverSplit(prover, PROOF)(c, [12, 11]);
    expect(() => checkSplit(c, parts, [12, 11])).not.toThrow();
    expect(() => checkSplit(c, [parts[1], parts[0]], [11, 12])).toThrow("does not reproduce");
    expect(() => checkSplit(c, [parts[0], { ...parts[1], codes: parts[1].codes.slice(1) }], [12, 10])).toThrow("does not reproduce");
    expect(overGuard({ mem: 1, cpu: 1, size: 1 }, GUARD)).toBe("");
    expect(overGuard({ mem: 4720000, cpu: 2820000000, size: 15400 }, GUARD)).toBe("");
    expect(() => overGuard({ mem: 1, cpu: 1 }, GUARD)).toThrow("measured size missing");
  });
});
