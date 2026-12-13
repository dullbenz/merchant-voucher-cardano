import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { checkDeployment, EXIT_ACTIONS, FACTORY_NAME_HEX, manifestDigest, manifestOf } from "./manifest.js";
import type { Deployment } from "./ports.js";

const POLICY = "ab".repeat(28);
const FH = "fc".repeat(28);
const REF = `${"5c".repeat(32)}#0`;

function dep(over: Partial<Deployment> = {}): Deployment {
  const base: Deployment = {
    id: "dep-1",
    manifestDigest: "",
    capabilities: ["create", "order", "claim"],
    preset: {
      id: "1",
      price: "5000000",
      receiptAda: "3000000",
      seed: "3000000",
      potReserve: "8000000",
      rootReserve: "3000000",
      capacity: 8,
      saleSeconds: 900,
      sealSeconds: 180,
      refundSeconds: 7200,
      iterations: 1024,
    },
    remainingCreates: 8,
    admissionsEnd: "120000000",
    factoryRef: `${"fa".repeat(32)}#0`,
    settingsRef: `${"5e".repeat(32)}#0`,
    policy: POLICY,
    scriptHex: "70" + POLICY,
    factoryHex: "70" + FH,
    factoryUnit: FH + FACTORY_NAME_HEX,
    scriptRefs: [REF],
    ...over,
  };
  return { ...base, manifestDigest: over.manifestDigest ?? manifestDigest(manifestOf(base)) };
}

describe("manifest digest", () => {
  it("is SHA-256 over the exact compact, key-sorted Manifest JSON", () => {
    const d = dep();
    // Written out by hand: keys sorted at every level, arrays in order, integers as numbers.
    const text =
      `{"factoryHex":"70${FH}","factoryUnit":"${FH}${FACTORY_NAME_HEX}","id":"dep-1","policy":"${POLICY}",` +
      `"preset":{"capacity":8,"id":"1","iterations":1024,"potReserve":"8000000","price":"5000000","receiptAda":"3000000",` +
      `"refundSeconds":7200,"rootReserve":"3000000","saleSeconds":900,"sealSeconds":180,"seed":"3000000"},` +
      `"scriptHex":"70${POLICY}","scriptRefs":["${REF}"]}`;
    expect(manifestDigest(manifestOf(d))).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    expect(FACTORY_NAME_HEX).toBe(Buffer.from("STEELDRAW/v1/factory").toString("hex"));
  });

  it("excludes mutable deployment state", () => {
    const a = dep();
    const b = dep({ factoryRef: `${"fb".repeat(32)}#3`, settingsRef: null, remainingCreates: 1, admissionsEnd: "130000000", capabilities: [] });
    expect(b.manifestDigest).toBe(a.manifestDigest);
  });
});

describe("checkDeployment", () => {
  it("accepts a well-formed deployment and filters capabilities to known actions", () => {
    const r = checkDeployment(dep({ capabilities: ["order", "merge", "claim", "order"] }));
    expect(r.ok && r.value.capabilities).toEqual(["order", "claim"]);
    expect(r.ok && r.value.settingsRef).toBe(`${"5e".repeat(32)}#0`);
  });

  it("does not offer create without a Settings ref", () => {
    const r = checkDeployment(dep({ settingsRef: null }));
    expect(r.ok && r.value.capabilities).toEqual(["order", "claim"]);
  });

  it("refuses malformed or inconsistent manifests and a pin mismatch", () => {
    const bad: Partial<Deployment>[] = [
      { manifestDigest: "00".repeat(32) },
      { scriptHex: "71" + POLICY },
      { policy: "ab" },
      { factoryHex: "71" + FH },
      { factoryUnit: FH },
      { scriptRefs: [] },
      { scriptRefs: [REF, REF] },
      { factoryRef: "x" },
      { settingsRef: "y" },
      { remainingCreates: -1 },
      { admissionsEnd: "0" },
      { preset: { ...dep().preset, extra: 1 } as never },
      { preset: { ...dep().preset, id: 1 } as never },
      { preset: { ...dep().preset, price: 5000000 } as never },
      { preset: { ...dep().preset, iterations: 1024.5 } },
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
