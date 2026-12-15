import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXIT_ACTIONS,
  RETAINED_PINS,
  checkDist,
  deploymentDigest,
  pinConfig,
  pinList,
  verifyLegacy,
} from "../scripts/release-pins.mjs";

const V3 = "ab".repeat(32);
const OLD = "ef".repeat(32);
const OTHER = "cd".repeat(32);
const root = new URL("../../", import.meta.url);
const text = (p: string) => readFileSync(new URL(p, root), "utf8");

test("V3 is the first release: nothing is retained, so a build needs no legacy pins", () => {
  assert.deepEqual([...RETAINED_PINS], []);
  assert.deepEqual(pinConfig({ current: V3 }), { current: V3, legacy: [] });
  assert.deepEqual(pinConfig({ current: V3, reviewedLegacy: "", approvedLegacy: "" }), { current: V3, legacy: [] });
  assert.deepEqual(pinConfig({ current: "" }), { current: "", legacy: [] });
});

test("legacy pin lists are strict: malformed, upper-case, blank or repeated entries fail instead of vanishing", () => {
  assert.deepEqual(pinList(""), []);
  assert.deepEqual(pinList(` ${OLD} , ${OTHER}`), [OLD, OTHER]);
  for (const bad of [OLD + ",", OLD.toUpperCase(), OLD.slice(1), `${OLD},${OLD}`, "x"]) assert.throws(() => pinList(bad));
});

test("a later upgrade keeps every retained release and needs reviewed = approved legacy pins", () => {
  const retained = [OLD];
  assert.deepEqual(pinConfig({ current: V3, reviewedLegacy: OLD, approvedLegacy: OLD, retained }), { current: V3, legacy: [OLD] });
  assert.deepEqual(
    pinConfig({ current: V3, reviewedLegacy: `${OTHER},${OLD}`, approvedLegacy: `${OLD},${OTHER}`, retained }).legacy,
    [OTHER, OLD],
  );
  assert.deepEqual(pinConfig({ current: OLD, retained }), { current: OLD, legacy: [] });
  assert.throws(() => pinConfig({ current: V3, retained }), /retained release/);
  assert.throws(() => pinConfig({ current: V3, reviewedLegacy: OTHER, approvedLegacy: OTHER, retained }), /retained release/);
  assert.throws(() => pinConfig({ current: V3, reviewedLegacy: OLD }), /approved/);
  assert.throws(() => pinConfig({ current: V3, approvedLegacy: OLD }), /approved/);
  assert.throws(() => pinConfig({ current: V3, reviewedLegacy: `${OLD},${OTHER}`, approvedLegacy: OLD }), /approved/);
  assert.throws(() => pinConfig({ current: V3, reviewedLegacy: `${OLD},${V3}`, approvedLegacy: `${OLD},${V3}` }), /current/);
  assert.throws(() => pinConfig({ current: "", reviewedLegacy: OLD, approvedLegacy: OLD }), /current pin/);
  assert.throws(() => pinConfig({ current: "zz" }), /64-hex/);
});

test("the pin digest covers exactly the V3 Manifest fields, like the browser and the service", async () => {
  const { manifestDigest } = await import("../src/review.ts");
  const { deployment } = await import("./fixtures.ts");
  const d = deployment();
  assert.equal(deploymentDigest(d as never), await manifestDigest(d));
  assert.notEqual(deploymentDigest({ ...d, network: "mainnet" } as never), deploymentDigest(d as never));
  assert.notEqual(deploymentDigest({ ...d, verifierHash: "bb".repeat(28) } as never), deploymentDigest(d as never));
  assert.equal(deploymentDigest({ ...d, capabilities: [], settings: { paused: true } } as never), deploymentDigest(d as never));
});

test("the uploaded bundle must embed the current and every legacy pin", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-dist-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "index-x.js"), `const a="${V3}",b="${OLD}";`);
  assert.ok(checkDist(dir, { current: V3, legacy: [] }));
  assert.ok(checkDist(dir, { current: V3, legacy: [OLD] }));
  assert.ok(checkDist(dir, { current: "", legacy: [] }));
  assert.throws(() => checkDist(dir, { current: V3, legacy: [OLD, OTHER] }), /embed/);
  writeFileSync(join(dir, "assets", "index-x.js"), `const a="${OTHER}";`);
  assert.throws(() => checkDist(dir, { current: V3, legacy: [] }), /embed/);
});

const legacyEntry = (phase: "drain" | "recovery", caps?: string[]) => {
  const d: Record<string, unknown> = {
    id: "sealdraw-preprod-" + "09".repeat(8), network: "preprod", policy: "aa".repeat(28), scriptHex: "70" + "aa".repeat(28),
    factoryHex: "70" + "09".repeat(28), factoryUnit: "09".repeat(28) + "ff", verifierHash: "bb".repeat(28),
    scriptRefs: ["01".repeat(32) + "#0", "02".repeat(32) + "#0"], preset: { id: "3", capacity: 16777216 }, writeMode: "open", phase,
    capabilities: caps ?? (phase === "drain" ? ["order", "fill", "contribute", ...EXIT_ACTIONS] : ["fill", "contribute", ...EXIT_ACTIONS]),
  };
  d.manifestDigest = deploymentDigest(d as never);
  return d;
};

test("with no legacy pins there is nothing to verify after deploy", () => {
  assert.ok(verifyLegacy({ deploymentId: "dep-3" }, []));
});

test("after a later upgrade, each older release is served once, matches its pin, never creates and keeps every exit", () => {
  for (const phase of ["drain", "recovery"] as const) {
    const l = legacyEntry(phase);
    const c = { deploymentId: "dep-2", legacyDeployments: [l] };
    assert.ok(verifyLegacy(c, [l.manifestDigest as string]));
    assert.ok(verifyLegacy({ deploymentId: "dep-2" }, []));
    assert.throws(() => verifyLegacy({ deploymentId: "dep-2" }, [l.manifestDigest as string]), /not served/);
    assert.throws(() => verifyLegacy({ ...c, legacyDeployments: [l, l] }, [l.manifestDigest as string]), /not served/);
    assert.throws(() => verifyLegacy({ ...c, legacyDeployments: [{ ...l, policy: "bb".repeat(28) }] }, [l.manifestDigest as string]), /match/);
    assert.throws(() => verifyLegacy({ ...c, legacyDeployments: [{ ...l, capabilities: ["create", ...(l.capabilities as string[])] }] }, [l.manifestDigest as string]), /create/);
    assert.throws(() => verifyLegacy({ ...c, legacyDeployments: [{ ...l, phase: undefined }] }, [l.manifestDigest as string]), /phase/);
    assert.throws(() => verifyLegacy({ ...c, deploymentId: l.id }, [l.manifestDigest as string]), /current/);
    for (const exit of EXIT_ACTIONS) {
      const lost = (l.capabilities as string[]).filter((a) => a !== exit);
      assert.throws(() => verifyLegacy({ ...c, legacyDeployments: [{ ...l, capabilities: lost }] }, [l.manifestDigest as string]), /lost exit/);
    }
  }
  const r = legacyEntry("recovery", ["order", "fill", ...EXIT_ACTIONS]);
  assert.throws(() => verifyLegacy({ deploymentId: "dep-2", legacyDeployments: [r] }, [r.manifestDigest as string]), /order/);
});

test("CI wiring: the app build checks its pins and the bundle before upload", () => {
  const site = text(".github/scripts/public-site.sh");
  assert.match(site, /node seal-draw-web\/scripts\/release-pins\.mjs config/);
  assert.match(site, /node seal-draw-web\/scripts\/release-pins\.mjs dist seal-draw-web\/dist/);
});
