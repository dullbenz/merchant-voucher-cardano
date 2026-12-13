import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serializeData } from "@meshsdk/core";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain ES module used by standalone CLI
import { chainStart, checkFee, checkJournal, configuration, discover, mix, oncePerDraw, POLICY, poll, WINDOW } from "./seal-poller.mjs";

const draw = "ab".repeat(24), hash = "ab".repeat(32), address = "test-only-script";
const close = 1_800_000_000_000;
const c = (alternative: number, ...fields: any[]) => ({ alternative, fields });
const terms = c(0, draw, c(0, c(0, "00".repeat(28)), c(1)), 5000000n, BigInt(close), 3000000n, 8000000n, 3000000n, 2000000n, 1024n, 900000n);
function tagged(token: string, lovelace: string, datum: ReturnType<typeof c>) {
  return { input: { txHash: hash, outputIndex: 0 }, output: {
    address, amount: [{ unit: "lovelace", quantity: lovelace }, { unit: POLICY + draw + token, quantity: "1" }],
    plutusData: serializeData(datum),
  } };
}
const open = tagged("", "11000000", c(0, terms, c(0), c(1), 0n));
const root = (merged = c(1)) => tagged("0001", "13000000", c(0, terms, 1n, 2n, 0n, "11".repeat(32), c(1), merged));

describe("seal discovery", () => {
  it("matches only the authenticated open pot and root during the half-open interval", () => {
    const items = [open, root()];
    expect(discover(items, address, close - 1)).toHaveLength(0);
    expect(discover(items, address, close)).toMatchObject([{ draw, start: close, end: close + WINDOW }]);
    expect(discover(items, address, close + WINDOW - 1)).toHaveLength(1);
    expect(discover(items, address, close + WINDOW)).toHaveLength(0);
    expect(discover([root()], address, close)).toHaveLength(0);
    expect(discover([open, root(c(0, c(0)))], address, close)).toHaveLength(0);
  });
  it("ignores foreign tokens, child nodes, short value and malformed data without suppressing good draws", () => {
    const bad = Array.from({length: 5}, () => root());
    bad[0].output.amount[1].unit = "01".repeat(28) + draw + "0001";
    bad[1].output.amount[1].unit = POLICY + draw + "0002";
    bad[2].output.amount[0].quantity = "12999999";
    bad[3].output.plutusData = "ff";
    bad[4].output.address = "wrong";
    expect(discover([open, ...bad], address, close)).toHaveLength(0);
    expect(discover([...bad, open, root(), root()], address, close)).toHaveLength(1);
  });
  it("orders fixed-width inputs with the domain tag (independent hashlib vector)", () => {
    expect(mix("11".repeat(32), "22".repeat(32))).toBe("2af00c0a9b63c2643db9c1fa99251e9859a36660d4bf8e38c3ad62501396bcb7");
  });
});

describe("service guards", () => {
  const cfg = { LOTBILL_SEAL_NETWORK: "yaci-42", INDEXER_URL: "http://localhost:8080/api/v1/", OGMIOS_URL: "ws://localhost:1337" };
  it("defaults to inactive and refuses submission without a complete explicit configuration", async () => {
    expect(await poll(configuration({}, false))).toEqual([{ status: "unconfigured", mode: "dry-run" }]);
    expect(() => configuration({}, true)).toThrow();
    expect(() => configuration(cfg, true)).toThrow();
    expect(configuration({ ...cfg, LOTBILL_SEAL_KEY_FILE: "/nonexistent" }, false).key).toBeUndefined();
  });
  it("rejects remote hosts, embedded credentials and wrong networks", () => {
    for (const overrides of [{ LOTBILL_SEAL_NETWORK: "mainnet" }, { INDEXER_URL: "https://localhost.example/" },
      { OGMIOS_URL: "ws://localhost@other/" }, { INDEXER_URL: "http://user@localhost/" }]) {
      expect(() => configuration({ ...cfg, ...overrides }, false)).toThrow();
    }
  });
  it("cross-checks node and indexer genesis, freshness, version and byte limit", () => {
    const b = { time: close / 1000, slot: 10 };
    const g = { network: "testnet", networkMagic: 42, startTime: new Date(close - 10000).toISOString() };
    const p = { version: { major: 11 }, maxTransactionSize: { bytes: 16384 } };
    expect(chainStart(b, g, p, close)).toBe(close - 10000);
    for (const changes of [{ networkMagic: 1 }, { network: "mainnet" }, { startTime: "bad" }]) {
      expect(() => chainStart(b, { ...g, ...changes }, p, close)).toThrow();
    }
    expect(() => chainStart(b, g, p, close + 20000)).toThrow();
    expect(() => chainStart(b, g, { ...p, version: { major: 10 } }, close)).toThrow();
    expect(() => chainStart(b, g, { ...p, maxTransactionSize: { bytes: 1000 } }, close)).toThrow();
  });
  it("caps fees before signing", () => {
    checkFee(1_500_000n);
    expect(() => checkFee(1_500_001n)).toThrow();
    expect(() => checkFee(0n)).toThrow();
  });
});

describe("durable per-draw reservation", () => {
  const dirs: string[] = [];
  const directory = () => { const d = mkdtempSync(join(tmpdir(), "lotbill-poll-test-")); dirs.push(d); return d; };
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); });
  it("refuses to reuse a bootstrap journal on a reset chain or with a changed reference", () => {
    const state = directory();
    const cfg = { state, hash, index: 0 };
    writeFileSync(join(state, "genesis"), String(close));
    writeFileSync(join(state, "reference"), hash + "#0\n");
    checkJournal(cfg, close);
    expect(() => checkJournal(cfg, close + 1000)).toThrow("different-devnet-genesis");
    expect(() => checkJournal({ ...cfg, index: 1 }, close)).toThrow("different-script-reference");
  });
  it("writes only the hash before submission, then reconciles an uncertain outcome after restart", async () => {
    const dir = directory();
    const prepare = vi.fn(async () => ({ hash, signed: "never-store-this" }));
    const send = vi.fn(async () => {
      expect(readFileSync(join(dir, readdirSync(dir)[0]), "utf8")).toBe(hash);
      throw Error("timeout");
    });
    const run = (seen: boolean) => oncePerDraw(dir, close, draw, async () => seen, prepare, send);
    expect((await run(false)).status).toBe("uncertain");
    expect((await run(false)).status).toBe("uncertain");
    expect((await run(true)).status).toBe("confirmed");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("prevents concurrent sends and allows a later attempt after a preflight failure", async () => {
    const dir = directory();
    const send = vi.fn(async () => hash);
    const run = (ok: boolean) => oncePerDraw(dir, close, draw, async () => false, async () => {
      if (!ok) throw Error("stale UTxO");
      return { hash, signed: "only-in-memory" };
    }, send);
    await expect(run(false)).rejects.toThrow("stale UTxO");
    expect(readdirSync(dir)).toHaveLength(0);
    await Promise.all([run(true), run(true)]);
    expect(send).toHaveBeenCalledTimes(1);
    chmodSync(dir, 0o755);
    await expect(run(true)).rejects.toThrow("unsafe-state-dir");
  });
});
