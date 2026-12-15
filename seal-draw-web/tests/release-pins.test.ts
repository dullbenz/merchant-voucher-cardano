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
import { legacyPins } from "../src/review.ts";

const PILOT = RETAINED_PINS[0];
const V2 = "ab".repeat(32);
const OTHER = "cd".repeat(32);
const root = new URL("../../", import.meta.url);
const text = (p: string) => readFileSync(new URL(p, root), "utf8");

test("the retained pilot pin is the one the hosted pilot service serves", () => {
  assert.match(text("off-chain/src/seal-draw/preprod/judge.mjs"), new RegExp(`export const pin = "${PILOT}"`));
});

test("legacy pin lists are strict: malformed, upper-case, blank or repeated entries fail instead of vanishing", () => {
  assert.deepEqual(pinList(""), []);
  assert.deepEqual(pinList(` ${PILOT} , ${OTHER}`), [PILOT, OTHER]);
  for (const bad of [PILOT + ",", PILOT.toUpperCase(), PILOT.slice(1), `${PILOT},${PILOT}`, "x"]) assert.throws(() => pinList(bad));
  // The browser silently ignores bad entries, which is why CI must reject them first.
  assert.deepEqual(legacyPins(PILOT.slice(1)), []);
});

test("an app build keeps every retained release and needs reviewed = approved legacy pins", () => {
  // Existing single-release uses keep working.
  assert.deepEqual(pinConfig({ current: PILOT }), { current: PILOT, legacy: [] });
  assert.deepEqual(pinConfig({ current: "" }), { current: "", legacy: [] });
  // Same-URL V2: the pilot must stay pinned as an older release.
  assert.deepEqual(pinConfig({ current: V2, reviewedLegacy: PILOT, approvedLegacy: PILOT }), { current: V2, legacy: [PILOT] });
  assert.deepEqual(pinConfig({ current: V2, reviewedLegacy: `${OTHER},${PILOT}`, approvedLegacy: `${PILOT},${OTHER}` }).legacy, [OTHER, PILOT]);
  assert.throws(() => pinConfig({ current: V2 }), /retained release/);
  assert.throws(() => pinConfig({ current: V2, reviewedLegacy: OTHER, approvedLegacy: OTHER }), /retained release/);
  assert.throws(() => pinConfig({ current: V2, reviewedLegacy: PILOT }), /approved/);
  assert.throws(() => pinConfig({ current: V2, approvedLegacy: PILOT }), /approved/);
  assert.throws(() => pinConfig({ current: V2, reviewedLegacy: `${PILOT},${OTHER}`, approvedLegacy: PILOT }), /approved/);
  assert.throws(() => pinConfig({ current: V2, reviewedLegacy: `${PILOT},${V2}`, approvedLegacy: `${PILOT},${V2}` }), /current/);
  assert.throws(() => pinConfig({ current: "", reviewedLegacy: PILOT, approvedLegacy: PILOT }), /current pin/);
  assert.throws(() => pinConfig({ current: "zz", reviewedLegacy: PILOT, approvedLegacy: PILOT }), /64-hex/);
});

test("the uploaded bundle must embed the current and every legacy pin", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-dist-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "index-x.js"), `const a="${V2}",b="${PILOT}";`);
  assert.ok(checkDist(dir, { current: V2, legacy: [PILOT] }));
  assert.ok(checkDist(dir, { current: "", legacy: [] }));
  assert.throws(() => checkDist(dir, { current: V2, legacy: [PILOT, OTHER] }), /embed/);
  writeFileSync(join(dir, "assets", "index-x.js"), `const a="${V2}";`);
  assert.throws(() => checkDist(dir, { current: V2, legacy: [PILOT] }), /embed/);
});

const legacyEntry = (phase: "drain" | "recovery", caps?: string[]) => {
  const d: Record<string, unknown> = {
    id: "seal-draw-preprod-" + "09".repeat(8), policy: "aa".repeat(28), scriptHex: "70" + "aa".repeat(28),
    factoryHex: "70" + "09".repeat(28), factoryUnit: "09".repeat(28) + "ff", scriptRefs: ["01".repeat(32) + "#0"],
    preset: { id: "1", capacity: 8 }, factoryMode: "counted", writeMode: "open", phase,
    capabilities: caps ?? (phase === "drain" ? ["order", "fill", "contribute", ...EXIT_ACTIONS] : ["fill", "contribute", ...EXIT_ACTIONS]),
  };
  d.manifestDigest = deploymentDigest(d as never);
  return d;
};

test("after deploy, each older release is served once, matches its pin, never creates and keeps every exit", () => {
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

test("CI wiring: the app build exports the browser's legacy variable from the checked config; the reviewer is untouched", () => {
  const site = text(".github/scripts/public-site.sh");
  const review = text("seal-draw-web/src/review.ts");
  const workflow = text(".github/workflows/seal-preview.yml");
  assert.match(review, /import\.meta\.env\?\.VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S/);
  assert.match(site, /legacy="\$\(node seal-draw-web\/scripts\/release-pins\.mjs config\)"/);
  assert.match(site, /export VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S="\$legacy"/);
  assert.match(site, /node seal-draw-web\/scripts\/release-pins\.mjs dist seal-draw-web\/dist/);
  assert.match(site, /unset VITE_SEALDRAW_MANIFEST_SHA256 VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S/);
  const reviewer = site.slice(site.indexOf("reviewer)"), site.indexOf("app)"));
  assert.doesNotMatch(reviewer, /LEGACY|release-pins/);
  assert.match(workflow, /REVIEWED_LEGACY_PINS: \$\{\{ inputs\.legacy_manifest_sha256s \}\}/);
  assert.match(workflow, /SEALDRAW_PUBLIC_LEGACY_PINS: \$\{\{ vars\.SEALDRAW_PUBLIC_LEGACY_PINS \}\}/);
  assert.match(workflow, /SEALDRAW_EXPECT_LEGACY_PINS="\$REVIEWED_LEGACY_PINS"/);
});

test("the dual-release Caddy site is the pilot's site with only the upstream port changed", () => {
  const judge = text("lace-hosting/judge.caddy");
  const releases = text("lace-hosting/releases.caddy");
  assert.match(text("off-chain/src/seal-draw/preprod/judge.mjs"), /server\.listen\(18791,"127\.0\.0\.1"/);
  assert.match(text("off-chain/src/seal-draw/preprod/releases-service.mjs"), /server\.listen\(18793, "127\.0\.0\.1"/);
  assert.equal(releases, judge.replace("reverse_proxy 127.0.0.1:18791", "reverse_proxy 127.0.0.1:18793"));
  assert.notEqual(releases, judge);
});
