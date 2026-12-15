// Pinned chain identities and slot/time conversion, per network.
import { describe, expect, it } from "vitest";

import { identityOf, IDENTITIES, isPinned, slotToIso, slotToPosix, type ChainIdentity } from "./identity.js";

const tip = { slot: "1", hash: "00".repeat(32), observedAt: "2026-01-01T00:00:00.000Z" };
const of = (n: "mainnet" | "preprod"): ChainIdentity => ({
  magic: IDENTITIES[n].magic,
  systemStart: IDENTITIES[n].systemStart,
  pinnedBlock: { ...IDENTITIES[n].pinnedBlock },
  tip,
});

describe("isPinned", () => {
  it("accepts only the exact pinned values of the named network", () => {
    const good = of("preprod");
    expect(isPinned("preprod", good)).toBe(true);
    expect(isPinned("preprod", { ...good, magic: 2 })).toBe(false);
    expect(isPinned("preprod", { ...good, systemStart: 1666656000 })).toBe(false);
    expect(isPinned("preprod", { ...good, pinnedBlock: null })).toBe(false);
    expect(isPinned("preprod", { ...good, pinnedBlock: { height: 5500000, hash: "ff".repeat(32) } })).toBe(false);
    expect(isPinned("preprod", { ...good, pinnedBlock: { height: 5500001, hash: good.pinnedBlock!.hash } })).toBe(false);
    expect(isPinned("preprod", null)).toBe(false);
  });

  it("never takes one network's identity for the other's", () => {
    expect(isPinned("mainnet", of("mainnet"))).toBe(true);
    expect(isPinned("mainnet", of("preprod"))).toBe(false);
    expect(isPinned("preprod", of("mainnet"))).toBe(false);
  });

  it("refuses an unknown network", () => {
    expect(() => identityOf("preview")).toThrow(/unknown network/);
    expect(() => isPinned("preview" as "preprod", of("preprod"))).toThrow(/unknown network/);
  });
});

describe("slot time", () => {
  it("preprod: 20 s Byron slots for 4 epochs, then 1 s slots", () => {
    expect(slotToPosix(0n, "preprod")).toBe(1654041600n);
    expect(slotToPosix(1n, "preprod")).toBe(1654041620n);
    expect(slotToPosix(86400n, "preprod")).toBe(1655769600n);
    expect(slotToIso(86400n, "preprod")).toBe("2022-06-21T00:00:00.000Z");
    expect(slotToPosix(86401n, "preprod")).toBe(1655769601n);
    expect(() => slotToPosix(-1n, "preprod")).toThrow();
  });

  it("mainnet: Shelley starts at slot 4492800 (2020-07-29T21:44:51Z)", () => {
    expect(slotToPosix(0n, "mainnet")).toBe(1506203091n);
    expect(slotToIso(4492800n, "mainnet")).toBe("2020-07-29T21:44:51.000Z");
    // slot = posix - 1591566291 after Shelley.
    expect(slotToPosix(100_000_000n, "mainnet")).toBe(1691566291n);
  });
});
