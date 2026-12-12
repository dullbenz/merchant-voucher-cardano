// The acceptance manifest checker (spec/acceptance.md, "Rules for the
// checker"). Run from the project root after `just test` has run both test
// phases:
//
//   node off-chain/scripts/check-manifest.mjs
//
// It reads the manifest (spec/vectors/test-manifest.json), the names in
// spec/acceptance.md, aiken check's JSON report (on-chain/build/check.json)
// and vitest's JSON report from the devnet phase
// (off-chain/build/vitest-devnet.json), and fails if:
//   • the names in spec/acceptance.md and the JSON manifest differ;
//   • a mandatory test is missing, skipped, todo or failed;
//   • a feature-bound test is absent without its feature listed as cut, or
//     present although its feature is cut;
//   • a report holds a test the manifest does not name (aiken), or any
//     skipped, todo or failed test (either report);
//   • the devnet phase ran no end-to-end test.
// It only reads reports; it runs nothing.
import { existsSync, readFileSync } from "node:fs";

const paths = {
  manifest: "spec/vectors/test-manifest.json",
  markdown: "spec/acceptance.md",
  aiken: "on-chain/build/check.json",
  vitest: "off-chain/build/vitest-devnet.json",
};

const problems = [];
const fail = (m) => problems.push(m);

for (const [what, path] of Object.entries(paths)) {
  if (!existsSync(path)) {
    console.error(`✗ ${what}: ${path} not found. Run \`just test\` from the project root first.`);
    process.exit(1);
  }
}

const manifest = JSON.parse(readFileSync(paths.manifest, "utf8"));
const cut = new Set(manifest.cut_features ?? []);
const featureNames = (bound) =>
  Object.entries(bound ?? {}).flatMap(([feature, names]) => names.map((name) => ({ feature, name })));

// 1. spec/acceptance.md and the JSON manifest name the same tests.
const md = readFileSync(paths.markdown, "utf8");
// Aiken names: the table rows of "Validator tests (Aiken) — mandatory", and
// every backticked name in the body of a "Validator tests (Aiken) — feature"
// section.
const sections = md.split(/^## /m).map((s) => ({ heading: s.split("\n")[0], body: s.slice(s.indexOf("\n") + 1) }));
const names = (text) => [...text.matchAll(/`([a-z][a-z0-9_]+)`/g)].map((m) => m[1]);
const mdAiken = new Set(
  sections.flatMap(({ heading, body }) => {
    if (heading.startsWith("Validator tests (Aiken) — mandatory")) {
      return body.split("\n").filter((l) => l.startsWith("|")).flatMap(names);
    }
    if (heading.startsWith("Validator tests (Aiken) — feature")) return names(body);
    return [];
  }),
);
const mdDevnet = new Set([...md.matchAll(/`(E\d+ [^`]+)`/g)].map((m) => m[1]));
const jsonAiken = new Set([
  ...manifest.aiken.mandatory,
  ...featureNames(manifest.aiken.feature_bound).map((f) => f.name),
]);
const jsonDevnet = new Set([
  ...manifest.devnet.mandatory,
  ...featureNames(manifest.devnet.feature_bound).map((f) => f.name),
]);
const diff = (a, b) => [...a].filter((x) => !b.has(x));
for (const n of diff(jsonAiken, mdAiken)) fail(`aiken test in the JSON manifest, not in acceptance.md: ${n}`);
for (const n of diff(mdAiken, jsonAiken)) fail(`aiken test in acceptance.md, not in the JSON manifest: ${n}`);
for (const n of diff(jsonDevnet, mdDevnet)) fail(`devnet test in the JSON manifest, not in acceptance.md: ${n}`);
for (const n of diff(mdDevnet, jsonDevnet)) fail(`devnet test in acceptance.md, not in the JSON manifest: ${n}`);

// 2. aiken check's report.
const aikenRaw = readFileSync(paths.aiken, "utf8");
const aiken = JSON.parse(aikenRaw.slice(aikenRaw.indexOf("{")));
const aikenStatus = new Map();
for (const m of aiken.modules ?? []) for (const t of m.tests ?? []) aikenStatus.set(t.title, t.status);
for (const [title, status] of aikenStatus) {
  if (!jsonAiken.has(title)) fail(`aiken test not in the manifest: ${title}`);
  if (status !== "pass") fail(`aiken test ${status}: ${title}`);
}

// 3. vitest's devnet report.
const vitest = JSON.parse(readFileSync(paths.vitest, "utf8"));
const vitestStatus = new Map();
for (const file of vitest.testResults ?? []) {
  for (const t of file.assertionResults ?? []) {
    vitestStatus.set(t.title, t.status);
    if (t.status !== "passed") fail(`vitest test ${t.status}: ${t.fullName ?? t.title}`);
  }
}

function checkRequired(kind, mandatory, bound, status, passed) {
  for (const name of mandatory) {
    const s = status.get(name);
    if (s === undefined) fail(`mandatory ${kind} test missing: ${name}`);
    else if (s !== passed) fail(`mandatory ${kind} test ${s}: ${name}`);
  }
  for (const { feature, name } of featureNames(bound)) {
    const s = status.get(name);
    if (cut.has(feature)) {
      if (s !== undefined) fail(`${kind} test of cut feature "${feature}" still present: ${name}`);
    } else if (s === undefined) {
      fail(`${kind} test of feature "${feature}" missing, and the feature is not listed as cut: ${name}`);
    } else if (s !== passed) {
      fail(`${kind} test of feature "${feature}" ${s}: ${name}`);
    }
  }
}
checkRequired("aiken", manifest.aiken.mandatory, manifest.aiken.feature_bound, aikenStatus, "pass");
checkRequired("devnet", manifest.devnet.mandatory, manifest.devnet.feature_bound, vitestStatus, "passed");

const e2e = [...vitestStatus.keys()].filter((t) => /^E\d+ /.test(t));
if (e2e.length === 0) fail("the devnet phase ran no end-to-end test");

if (problems.length > 0) {
  console.error(`✗ Acceptance manifest check failed (${problems.length}):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
const passedAiken = [...aikenStatus.values()].filter((s) => s === "pass").length;
console.log(
  `✓ Acceptance manifest: ${passedAiken} aiken tests and ${e2e.length} devnet end-to-end tests passed ` +
    `(${vitestStatus.size} tests in the devnet phase), none skipped; cut features: ${[...cut].join(", ") || "none"}.`,
);
