import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { isPinnedPreprod, PREPROD, slotToIso, slotToPosix, type ChainIdentity } from "./identity.js";

const good: ChainIdentity = {
  magic: 1,
  systemStart: 1654041600,
  pinnedBlock: { ...PREPROD.pinnedBlock },
  tip: { slot: "100", hash: "00".repeat(32), observedAt: "2026-12-13T00:00:00.000Z" },
};

describe("pinned Preprod identity", () => {
  it("matches REVIEW_IDENTITY in review.ts (read as text so Mesh is not loaded)", () => {
    const src = readFileSync(fileURLToPath(new URL("../../review.ts", import.meta.url)), "utf8");
    const block = src.slice(src.indexOf("REVIEW_IDENTITY = {"), src.indexOf("} as const;"));
    expect(block).toContain(`magic: ${PREPROD.magic},`);
    expect(block).toContain(`systemStart: ${PREPROD.systemStart},`);
    expect(block).toContain(`height: ${PREPROD.pinnedBlock.height},`);
    expect(block).toContain(`hash: "${PREPROD.pinnedBlock.hash}"`);
  });

  it("accepts only the exact pins", () => {
    expect(isPinnedPreprod(good)).toBe(true);
    expect(isPinnedPreprod({ ...good, magic: 2 })).toBe(false);
    expect(isPinnedPreprod({ ...good, magic: 764824073 })).toBe(false);
    expect(isPinnedPreprod({ ...good, systemStart: 1666656000 })).toBe(false);
    expect(isPinnedPreprod({ ...good, pinnedBlock: null })).toBe(false);
    expect(isPinnedPreprod({ ...good, pinnedBlock: { height: 5500000, hash: "ff".repeat(32) } })).toBe(false);
    expect(isPinnedPreprod({ ...good, pinnedBlock: { height: 5500001, hash: PREPROD.pinnedBlock.hash } })).toBe(false);
    expect(isPinnedPreprod(null)).toBe(false);
  });

  it("converts slots through the Byron and Shelley eras", () => {
    expect(slotToPosix(0n)).toBe(1654041600n);
    expect(slotToPosix(1n)).toBe(1654041620n);
    expect(slotToPosix(86400n)).toBe(1655769600n);
    expect(slotToIso(86400n)).toBe("2022-06-21T00:00:00.000Z");
    expect(slotToPosix(86401n)).toBe(1655769601n);
    expect(() => slotToPosix(-1n)).toThrow();
  });
});
