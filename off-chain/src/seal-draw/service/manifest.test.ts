import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { checkDeployment, EXIT_ACTIONS, FACTORY_NAME_HEX, manifestDigest, manifestOf } from "./manifest.js";
import type { Deployment, Preset } from "./ports.js";

const POLICY = "ab".repeat(28);
const FH = "fc".repeat(28);
const VH = "ee".repeat(28);
const REF = `${"5c".repeat(32)}#0`;
const VREF = `${"5d".repeat(32)}#0`;

const PRESET: Preset = {
  id: "3",
  receiptAda: "3000000",
  seed: "3000000",
  potReserve: "8000000",
  rootReserve: "3000000",
  verifyReserve: "12000000",
  minPrice: "1000000",
  maxPrice: "100000000000",
  sealSeconds: 600,
  refundSeconds: 21600,
  iterations: 1_600_000_000,
  minSaleSeconds: 600,
  maxSaleSeconds: 2_592_000,
  capacity: 16_777_216,
};

function dep(over: Partial<Deployment> = {}, network = "preprod"): Deployment {
  const h = network === "mainnet" ? "71" : "70";
  const base: Deployment = {
    id: `sealdraw-${network}-${FH.slice(0, 16)}`,
    manifestDigest: "",
    capabilities: ["create", "order", "claim"],
    preset: { ...PRESET },
    factoryRef: `${"fa".repeat(32)}#0`,
    settingsRef: `${"5e".repeat(32)}#0`,
    settings: { paused: false, minPrice: "1000000", minSaleSeconds: 600, maxSaleSeconds: 2_592_000 },
    network,
    policy: POLICY,
    scriptHex: h + POLICY,
    factoryHex: h + FH,
    factoryUnit: FH + FACTORY_NAME_HEX,
    verifierHash: VH,
    scriptRefs: [REF, VREF],
    ...over,
  };
  return { ...base, manifestDigest: over.manifestDigest ?? manifestDigest(manifestOf(base)) };
}

describe("manifest digest", () => {
  it("is SHA-256 over the exact compact, key-sorted Manifest JSON", () => {
    const d = dep();
    // Written out by hand: keys sorted at every level, arrays in order, integers as numbers.
    const text =
      `{"factoryHex":"70${FH}","factoryUnit":"${FH}${FACTORY_NAME_HEX}","id":"sealdraw-preprod-${FH.slice(0, 16)}",` +
      `"network":"preprod","policy":"${POLICY}",` +
      `"preset":{"capacity":16777216,"id":"3","iterations":1600000000,"maxPrice":"100000000000","maxSaleSeconds":2592000,` +
      `"minPrice":"1000000","minSaleSeconds":600,"potReserve":"8000000","receiptAda":"3000000","refundSeconds":21600,` +
      `"rootReserve":"3000000","sealSeconds":600,"seed":"3000000","verifyReserve":"12000000"},` +
      `"scriptHex":"70${POLICY}","scriptRefs":["${REF}","${VREF}"],"verifierHash":"${VH}"}`;
    expect(manifestDigest(manifestOf(d))).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    expect(FACTORY_NAME_HEX).toBe(Buffer.from("SEALDRAW/v3/factory").toString("hex"));
  });

  it("excludes mutable deployment state", () => {
    const a = dep();
    const b = dep({
      factoryRef: `${"fb".repeat(32)}#3`,
      settingsRef: null,
      settings: { paused: true, minPrice: "5000000", minSaleSeconds: 3600, maxSaleSeconds: 7200 },
      capabilities: [],
    });
    expect(b.manifestDigest).toBe(a.manifestDigest);
  });

  it("differs between networks", () => {
    expect(dep({}, "mainnet").manifestDigest).not.toBe(dep().manifestDigest);
  });
});

describe("checkDeployment", () => {
  it("accepts a well-formed deployment and filters capabilities to known actions", () => {
    const r = checkDeployment(dep({ capabilities: ["order", "merge", "claim", "order"] }));
    expect(r.ok && r.value.capabilities).toEqual(["order", "claim"]);
    expect(r.ok && r.value.settingsRef).toBe(`${"5e".repeat(32)}#0`);
  });

  it("accepts a mainnet deployment with the mainnet script header", () => {
    expect(checkDeployment(dep({}, "mainnet")).ok).toBe(true);
    // A testnet header on mainnet is refused.
    expect(checkDeployment(dep({ scriptHex: "70" + POLICY }, "mainnet")).ok).toBe(false);
  });

  it("does not offer create without a Settings ref", () => {
    const r = checkDeployment(dep({ settingsRef: null }));
    expect(r.ok && r.value.capabilities).toEqual(["order", "claim"]);
  });

  it("refuses malformed or inconsistent manifests and a pin mismatch", () => {
    const bad: Partial<Deployment>[] = [
      { manifestDigest: "00".repeat(32) },
      { network: "preview" },
      { id: "dep-1" },
      { scriptHex: "71" + POLICY },
      { policy: "ab" },
      { factoryHex: "71" + FH },
      { factoryUnit: FH },
      { verifierHash: "ee" },
      { scriptRefs: [] },
      { scriptRefs: [REF] },
      { scriptRefs: [REF, REF] },
      { factoryRef: "x" },
      { settingsRef: "y" },
      { preset: { ...PRESET, extra: 1 } as never },
      { preset: { ...PRESET, id: 3 } as never },
      { preset: { ...PRESET, minPrice: 1000000 } as never },
      { preset: { ...PRESET, iterations: 1024.5 } },
      { preset: { ...PRESET, minPrice: "0" } },
      { preset: { ...PRESET, minPrice: "200000000000" } },
      { preset: { ...PRESET, minSaleSeconds: 3_000_000 } },
      { preset: { ...PRESET, capacity: 8 } },
    ];
    for (const over of bad) expect(checkDeployment(dep(over)).ok, JSON.stringify(over)).toBe(false);
    const d = dep();
    expect(checkDeployment(d, d.manifestDigest).ok).toBe(true);
    expect(checkDeployment(d, "11".repeat(32)).ok).toBe(false);
  });

  it("exit actions are the spec's drain set", () => {
    expect([...EXIT_ACTIONS]).toEqual(["cancel", "claim", "refund", "close", "reclaim", "burnLosing"]);
  });
});
