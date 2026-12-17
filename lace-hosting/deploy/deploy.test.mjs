// Automatic deployment (lace-hosting/deploy): CI plan, host deployer and the
// workflow's static guarantees. Offline: temp directories and a fake host.
import { strict as assert } from "node:assert"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { deployPlan, knownHosts, planOutputs, remoteCommand, surfaces, vpsStep, VPS_PATHS } from "./plan.mjs"
import { adopt, checkConfig, checkEntries, checkRelease, deploy, digestOf, parseCommand, rollback, status } from "./host.mjs"
import { checkBlueprint, VALIDATOR_PINS } from "./blueprint-pins.mjs"

const P1 = "243baca2e6c5ea261d584a32afdd81b4072efbf809211616cb155bfd64c16b0d"
const SHA = "a".repeat(40), SHA2 = "b".repeat(40), SHA0 = "c".repeat(40)
const KEY = "AAAAC3NzaC1lZDI1NTE5AAAAI" + "Q".repeat(43)
const HOST = "ops.sealdraw.example"
const dep2 = { id: "dep-2", network: "preprod", policy: "p2", scriptHex: "", factoryHex: "", factoryUnit: "", verifierHash: "v2", scriptRefs: ["x#0", "x#1"], preset: { id: "3" } }
const P2 = digestOf(dep2)
const dep1 = { id: "dep-1", network: "preprod", policy: "p1", scriptHex: "", factoryHex: "", factoryUnit: "", verifierHash: "v1", scriptRefs: ["y#0", "y#1"], preset: { id: "3" } }
const P1X = digestOf(dep1)

const base = {
  SEALDRAW_DEPLOY: "enabled", SEALDRAW_DEPLOY_MODE: "live", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_SHA: SHA, MAIN_HEAD: SHA,
  SEALDRAW_DEPLOY_SURFACES: "app,vps", SEALDRAW_PUBLIC_PIN: P2, SEALDRAW_PUBLIC_LEGACY_PINS: "",
  SEALDRAW_VPS_HOST: HOST, SEALDRAW_VPS_USER: "sealdraw-deploy", SEALDRAW_VPS_KNOWN_HOSTS: `${HOST} ssh-ed25519 ${KEY}`,
}

test("deploy plan: off by default, main tip only, fixed order, approved pins, pinned host key", () => {
  assert.deepEqual(deployPlan({ ...base, SEALDRAW_DEPLOY: "" }).deploy, false)
  const p = deployPlan(base)
  assert.deepEqual(p.surfaces, ["vps", "app"])
  assert.equal(p.pin, P2)
  assert.deepEqual(p.legacy, [])
  // No release is retained under V3; the legacy mechanism still works for a later upgrade.
  assert.deepEqual(deployPlan({ ...base, SEALDRAW_PUBLIC_LEGACY_PINS: P1 }).legacy, [P1])
  assert.equal(p.smokeArgs, "")
  assert.throws(() => deployPlan({ ...base, MAIN_HEAD: SHA2 }), /advanced/)
  assert.throws(() => deployPlan({ ...base, GITHUB_REF: "refs/heads/x" }), /main/)
  assert.throws(() => deployPlan({ ...base, GITHUB_EVENT_NAME: "pull_request" }), /event/)
  assert.throws(() => deployPlan({ ...base, SEALDRAW_PUBLIC_PIN: "", SEALDRAW_PUBLIC_LEGACY_PINS: P1 }), /legacy pins need a current pin/)
  assert.throws(() => deployPlan({ ...base, SEALDRAW_PUBLIC_PIN: "", SEALDRAW_PUBLIC_LEGACY_PINS: "", SEALDRAW_DEPLOY_SURFACES: "app" }), /PIN required/)
  assert.throws(() => deployPlan({ ...base, SEALDRAW_DEPLOY_SURFACES: "reviewer" }), /unknown surface reviewer/)
  assert.throws(() => deployPlan({ ...base, SEALDRAW_SMOKE_MODE: "loose" }), /SMOKE_MODE/)
  assert.equal(deployPlan({ ...base, SEALDRAW_SMOKE_MODE: "open" }).smokeArgs, "--open")
  // An unset GitHub variable arrives as "": the smoke default, not an error.
  assert.equal(deployPlan({ ...base, SEALDRAW_SMOKE_MODE: "" }).smokeMode, "disabled")
  // Smoke mode and deploy stage are separate settings and never overwrite each other.
  const both = deployPlan({ ...base, SEALDRAW_SMOKE_MODE: "open", SEALDRAW_DEPLOY_MODE: "live" })
  assert.deepEqual([both.mode, both.smokeMode, both.smokeArgs, both.action], ["live", "open", "--open", "deploy"])
  const dry = deployPlan({ ...base, SEALDRAW_SMOKE_MODE: "open", SEALDRAW_DEPLOY_MODE: "" })
  assert.deepEqual([dry.mode, dry.smokeMode, dry.action], ["dry-run", "open", "check"])
  // The plan job never sees connection settings: they are not checked (or needed) there.
  const noVps = { ...base }
  delete noVps.SEALDRAW_VPS_HOST; delete noVps.SEALDRAW_VPS_USER; delete noVps.SEALDRAW_VPS_KNOWN_HOSTS
  assert.equal(deployPlan(noVps).action, "deploy")
  for (const bad of ["", "", "vps,vps", "vps,worker"]) assert.throws(() => surfaces(bad))
})

test("vps job: action, commit and pins only from plan outputs; connection only from sealdraw-vps", () => {
  const out = planOutputs(deployPlan(base))
  const vpsEnv = { GITHUB_SHA: SHA, MAIN_HEAD: SHA, PLAN_ACTION: out.action, PLAN_SHA: out.sha, PLAN_PIN: out.pin, PLAN_LEGACY: out.legacy,
    PLAN_EXPECTED: out.expected, SEALDRAW_VPS_HOST: HOST, SEALDRAW_VPS_USER: "sealdraw-deploy", SEALDRAW_VPS_KNOWN_HOSTS: `${HOST} ssh-ed25519 ${KEY}` }
  const digest = "d".repeat(64)
  // Same command whether computed in the plan job or from its outputs in the vps job.
  assert.equal(remoteCommand(vpsStep(vpsEnv), digest), remoteCommand(deployPlan(base), digest))
  // The vps job ignores plan-only pin variables even if present, and needs none of them.
  assert.equal(remoteCommand(vpsStep({ ...vpsEnv, SEALDRAW_PUBLIC_PIN: "f".repeat(64) }), digest), remoteCommand(deployPlan(base), digest))
  // Dry run and rollback outputs round-trip too.
  const dry = planOutputs(deployPlan({ ...base, SEALDRAW_DEPLOY_MODE: "" }))
  assert.equal(vpsStep({ ...vpsEnv, PLAN_ACTION: dry.action }).action, "check")
  const rb = planOutputs(deployPlan({ ...base, GITHUB_EVENT_NAME: "workflow_dispatch", INPUT_ACTION: "rollback", INPUT_RELEASE_SHA: SHA2 }))
  assert.equal(remoteCommand(vpsStep({ ...vpsEnv, PLAN_ACTION: rb.action, PLAN_EXPECTED: rb.expected })), "rollback " + SHA2)
  // Refusals.
  for (const [patch, why] of [
    [{ PLAN_ACTION: "setup" }, /plan action/], [{ PLAN_ACTION: "" }, /plan action/],
    [{ MAIN_HEAD: SHA2 }, /advanced/], [{ PLAN_SHA: SHA2 }, /advanced/],
    [{ PLAN_PIN: "" }, /plan pin/], [{ PLAN_LEGACY: P2 }, /legacy/], [{ PLAN_LEGACY: P1 + "," + P1 }, /legacy/], [{ PLAN_LEGACY: "xyz" }, /legacy/],
    [{ PLAN_ACTION: "rollback", PLAN_EXPECTED: "" }, /rollback target/], [{ PLAN_EXPECTED: SHA2 }, /rollback target/],
    [{ SEALDRAW_VPS_USER: "root" }, /non-root/], [{ SEALDRAW_VPS_HOST: "203.0.113.4" }, /DNS name/], [{ SEALDRAW_VPS_KNOWN_HOSTS: "" }, /pinned host key/],
  ]) assert.throws(() => vpsStep({ ...vpsEnv, ...patch }), why, JSON.stringify(patch))
})

test("pinned host keys: exact host, modern key types, no wildcard, hashed name or marker", () => {
  assert.equal(knownHosts(`${HOST} ssh-ed25519 ${KEY}\n`, HOST), `${HOST} ssh-ed25519 ${KEY}\n`)
  for (const bad of ["", `*.sealdraw.example ssh-ed25519 ${KEY}`, `other.example ssh-ed25519 ${KEY}`, `${HOST} ssh-rsa ${KEY}`,
    `|1|abc= ssh-ed25519 ${KEY}`, `@cert-authority ${HOST} ssh-ed25519 ${KEY}`, `${HOST} ssh-ed25519 short`, `${HOST} ssh-ed25519 ${KEY} comment`])
    assert.throws(() => knownHosts(bad, HOST), bad)
})

test("dispatch: deploy only the reviewed tip; rollback names the release it replaces and touches only the VPS", () => {
  const d = { ...base, GITHUB_EVENT_NAME: "workflow_dispatch", INPUT_ACTION: "deploy", INPUT_RELEASE_SHA: SHA }
  assert.equal(deployPlan(d).action, "deploy")
  assert.throws(() => deployPlan({ ...d, INPUT_RELEASE_SHA: SHA2 }), /reviewed main tip/)
  const r = deployPlan({ ...d, INPUT_ACTION: "rollback", INPUT_RELEASE_SHA: SHA2 })
  assert.deepEqual(r.surfaces, ["vps"])
  assert.deepEqual(parseCommand(remoteCommand(r)), { verb: "rollback", expected: SHA2 })
  const digest = "d".repeat(64)
  assert.deepEqual(parseCommand(remoteCommand(deployPlan(base), digest)), { verb: "deploy", sha: SHA, digest, pin: P2, legacy: [] })
  assert.throws(() => deployPlan({ ...d, INPUT_ACTION: "setup" }), /deploy, rollback or check/)
})

test("staged adoption: dry-run by default, manual rehearsal, then live pushes", () => {
  const digest = "d".repeat(64)
  const d = { ...base, GITHUB_EVENT_NAME: "workflow_dispatch", INPUT_RELEASE_SHA: SHA }
  // Unset mode is a dry run: a push and even a dispatched deploy only send `check`, to the VPS only.
  for (const mode of [undefined, "", "dry-run"]) {
    for (const env of [{ ...base, SEALDRAW_DEPLOY_MODE: mode }, { ...d, SEALDRAW_DEPLOY_MODE: mode, INPUT_ACTION: "deploy" }]) {
      const p = deployPlan(env)
      assert.equal(p.mode, "dry-run")
      assert.equal(p.action, "check")
      assert.deepEqual(p.surfaces, ["vps"])
      assert.deepEqual(parseCommand(remoteCommand(p, digest)), { verb: "check", sha: SHA, digest, pin: P2, legacy: [] })
    }
    assert.throws(() => deployPlan({ ...d, SEALDRAW_DEPLOY_MODE: mode, INPUT_ACTION: "rollback", INPUT_RELEASE_SHA: SHA2 }), /manual or live/)
  }
  // Manual: pushes still only check; a reviewed dispatch deploys and rolls back.
  const m = { SEALDRAW_DEPLOY_MODE: "manual" }
  assert.equal(deployPlan({ ...base, ...m }).action, "check")
  assert.deepEqual(deployPlan({ ...base, ...m }).surfaces, ["vps"])
  assert.equal(deployPlan({ ...d, ...m, INPUT_ACTION: "deploy" }).action, "deploy")
  assert.deepEqual(deployPlan({ ...d, ...m, INPUT_ACTION: "deploy" }).surfaces, ["vps", "app"])
  assert.equal(deployPlan({ ...d, ...m, INPUT_ACTION: "rollback", INPUT_RELEASE_SHA: SHA2 }).action, "rollback")
  assert.equal(deployPlan({ ...d, ...m, INPUT_ACTION: "check" }).action, "check")
  assert.throws(() => deployPlan({ ...d, ...m, INPUT_ACTION: "check", INPUT_RELEASE_SHA: SHA2 }), /reviewed main tip/)
  // Live: a push deploys.
  assert.equal(deployPlan(base).action, "deploy")
  assert.throws(() => deployPlan({ ...base, SEALDRAW_DEPLOY_MODE: "auto" }), /dry-run, manual or live/)
  assert.throws(() => remoteCommand({ ...deployPlan(base), action: "setup" }, digest), /action/)
})

test("host check is a dry run: every deploy refusal, but nothing extracted, switched or restarted", async () => {
  const h = host()
  try {
    assert.throws(() => checkRelease(h.cfg, h.cmd({ verb: "check" }), h.tar, h.sys), /not installed by this deployer/)
    adopt(h.cfg, SHA0, h.sys)
    assert.throws(() => checkRelease(h.cfg, h.cmd({ verb: "check", legacy: [] }), h.tar, h.sys), /pins differ/)
    assert.throws(() => checkRelease(h.cfg, h.cmd({ verb: "check", digest: "0".repeat(64) }), h.tar, h.sys), /archive digest/)
    h.beat(h.units[2], { following: "e".repeat(64) })
    assert.throws(() => checkRelease(h.cfg, h.cmd({ verb: "check" }), h.tar, h.sys), /unconfirmed transaction/)
    h.beat(h.units[2])
    const r = checkRelease(h.cfg, h.cmd({ verb: "check" }), h.tar, h.sys)
    assert.deepEqual(r, { result: "checked", sha: SHA, current: SHA0, unchanged: false, changed: false,
      wouldRestart: ["sealdraw-service.service", "sealdraw-worker-a.service", "sealdraw-worker-b.service"] })
    assert.deepEqual(h.calls, [])
    assert.equal(readlinkSync(join(h.root, "current")), "releases/" + SHA0)
    assert.equal(existsSync(join(h.root, "releases", SHA)), false)
    assert.equal(existsSync(join(h.root, "check-" + SHA + ".tar")), false)
    assert.equal(existsSync(join(h.root, "deploy.lock")), false)
    // A failed V1 worker is refused (owner action), never started by a check.
    h.states["sealdraw-worker-a.service"] = "failed"
    assert.throws(() => checkRelease(h.cfg, h.cmd({ verb: "check" }), h.tar, h.sys), /needs the owner/)
    h.states["sealdraw-worker-a.service"] = "active"
    // An absent (stopped) V2 worker is reported and left alone: not in wouldRestart, no systemctl call.
    h.states["sealdraw-worker-b.service"] = "inactive"
    assert.deepEqual(checkRelease(h.cfg, h.cmd({ verb: "check" }), h.tar, h.sys).wouldRestart, ["sealdraw-service.service", "sealdraw-worker-a.service"])
    assert.deepEqual(h.calls, [])
    h.states["sealdraw-worker-b.service"] = "active"
    // A real deploy after a passing check still works, and a check of the live release reports it unchanged.
    await deploy(h.cfg, h.cmd(), h.tar, h.sys)
    assert.equal(checkRelease(h.cfg, h.cmd({ verb: "check" }), h.tar, h.sys).unchanged, true)
  } finally { h.cleanup() }
})

test("host command grammar refuses everything else", () => {
  for (const bad of ["", "status; id", "deploy", `deploy ${SHA} ${"d".repeat(64)} ${P2}`, `deploy ${SHA} ${"d".repeat(64)} ${P2} ${P2}`,
    `deploy ${SHA} ${"d".repeat(64)} ${P2} ${P1},${P1}`, `rollback ${SHA} now`, "adopt " + SHA, "sh -c id", `deploy ${SHA} x ${P2} -`])
    assert.throws(() => parseCommand(bad), bad)
  assert.deepEqual(parseCommand(`deploy ${SHA} ${"d".repeat(64)} ${P2} -`).legacy, [])
})

test("host archive entries: files and directories only, relative, with the lockfile and one built blueprint", () => {
  const ok = [{ type: "dir", name: "off-chain" }, { type: "file", name: "off-chain/package-lock.json" }, { type: "file", name: "blueprint/plutus.json" }]
  checkEntries(ok)
  for (const bad of [[], [...ok, { type: "other", name: "off-chain/link" }], [...ok, { type: "file", name: "/etc/passwd" }],
    [...ok, { type: "file", name: "off-chain/../../x" }], [{ type: "file", name: "a" }], ok.slice(0, 2), [...ok, ok[2]]])
    assert.throws(() => checkEntries(bad))
})

test("blueprint pins: a clean build must reproduce the deployed SealDraw validators", () => {
  const path = new URL("../../blueprint/plutus.json", import.meta.url)
  const local = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null
  // A clean checkout has no blueprint until the pinned Aiken build runs (CI builds it first).
  if (local) assert(checkBlueprint(local))
  const v = (title, hash) => ({ title, hash })
  const good = { validators: Object.entries(VALIDATOR_PINS).flatMap(([n, h]) => [v(n + ".mint", h), v(n + ".spend", h)]) }
  assert(checkBlueprint(good))
  const changed = structuredClone(good)
  changed.validators[3].hash = "00".repeat(28)
  assert.throws(() => checkBlueprint(changed), /differs from the pinned/)
  assert.throws(() => checkBlueprint({ validators: good.validators.slice(2) }), /no seal_draw\.seal_draw$/)
  assert.throws(() => checkBlueprint({}), /CIP-57/)
})

// ---- a fake host ---------------------------------------------------------------------------

function host({ pins = { current: P2, legacy: [P1X] }, workerState = "active" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "sd-deploy-"))
  const unitDir = join(root, "units")
  mkdirSync(join(root, "releases", SHA0), { recursive: true })
  mkdirSync(unitDir)
  symlinkSync("releases/" + SHA0, join(root, "current"))
  const unitText = (n) => `[Service]\nExecStart=/usr/bin/node ${root}/current/off-chain/${n}\n`
  const units = [
    { name: "sealdraw-service.service", kind: "service", context: "http://127.0.0.1:18793/api/v1/context" },
    { name: "sealdraw-worker-a.service", kind: "worker", pin: P1X, heartbeat: join(root, "hb-a.json") },
    { name: "sealdraw-worker-b.service", kind: "worker", pin: P2, heartbeat: join(root, "hb-b.json") },
  ]
  for (const u of units) {
    writeFileSync(join(unitDir, u.name), unitText(u.name))
    u.sha256 = createHash("sha256").update(unitText(u.name)).digest("hex")
  }
  const cfg = checkConfig({ root, unitDir, pins, units, healthSeconds: 30, prepare: [["npm", "ci", "--ignore-scripts"]] })
  let clock = 1_800_000_000_000
  const calls = []
  const states = { "sealdraw-service.service": "active", "sealdraw-worker-a.service": "active", "sealdraw-worker-b.service": workerState }
  const beats = {}
  const beat = (u, o = {}) => { beats[u.heartbeat] = JSON.stringify({ v: 2, pin: u.pin, ms: clock - 1000, running: true, funded: true, following: null, ...o }) }
  let healthy = () => true
  const sys = {
    unitFile: (p) => readFileSync(p, "utf8"),
    isActive: (n) => states[n],
    systemctl: (verb, n) => {
      calls.push(verb + " " + n)
      for (const u of units) if (u.name === n && u.kind === "worker" && verb !== "stop") beat(u)
    },
    list: (file) => JSON.parse(readFileSync(file, "utf8")).map(({ type, name }) => ({ type, name })),
    extract: (file, dir) => {
      for (const e of JSON.parse(readFileSync(file, "utf8"))) {
        if (e.type === "dir") mkdirSync(join(dir, e.name), { recursive: true })
        else { mkdirSync(dirname(join(dir, e.name)), { recursive: true }); writeFileSync(join(dir, e.name), e.content ?? "") }
      }
    },
    run: (c, args, cwd) => calls.push("run " + [c, ...args].join(" ") + " in " + cwd.slice(root.length)),
    fetchJson: async () => {
      if (!healthy(readlinkSync(join(root, "current")))) throw Error("down")
      return { identity: { ok: true }, deployment: { ...dep2, manifestDigest: P2 }, legacyDeployments: [{ ...dep1, manifestDigest: P1X, capabilities: ["cancel", "claim"] }] }
    },
    readFile: (p) => { if (!(p in beats)) throw Error("no heartbeat"); return beats[p] },
    now: () => clock,
    sleep: async (ms) => { clock += ms },
  }
  for (const u of units.filter((x) => x.kind === "worker")) beat(u)
  const tar = Buffer.from(JSON.stringify([{ type: "dir", name: "off-chain" }, { type: "file", name: "off-chain/package-lock.json", content: "{}" }, { type: "file", name: "blueprint/plutus.json", content: "{}" }]))
  const cmd = (o = {}) => ({ verb: "deploy", sha: SHA, digest: createHash("sha256").update(tar).digest("hex"), pin: P2, legacy: [P1X], ...o })
  return { root, cfg, sys, calls, states, beats, beat, units, tar, cmd, setHealthy: (f) => { healthy = f }, cleanup: () => rmSync(root, { recursive: true }) }
}

test("host refuses to replace anything it did not install, or that changed under it", async () => {
  const h = host()
  try {
    // Not adopted yet: the current directory is the owner's.
    await assert.rejects(deploy(h.cfg, h.cmd(), h.tar, h.sys), /not installed by this deployer/)
    assert.equal(adopt(h.cfg, SHA0, h.sys).result, "adopted")
    // The marker belongs to the release's owner, whoever ran adopt.
    const rel = statSync(join(h.root, "releases", SHA0)), mark = statSync(join(h.root, "releases", SHA0, ".sealdraw-deployed"))
    assert.deepEqual([mark.uid, mark.gid], [rel.uid, rel.gid])
    // Pins differ from the host's own configuration.
    await assert.rejects(deploy(h.cfg, h.cmd({ pin: P1X, legacy: [] }), h.tar, h.sys), /pins differ/)
    await assert.rejects(deploy(h.cfg, h.cmd({ legacy: [] }), h.tar, h.sys), /pins differ/)
    // A unit file edited outside the deployer.
    const unit = join(h.cfg.unitDir, h.units[0].name)
    const saved = readFileSync(unit, "utf8")
    writeFileSync(unit, saved.replace("node", "node --inspect"))
    await assert.rejects(deploy(h.cfg, h.cmd(), h.tar, h.sys), /changed outside/)
    writeFileSync(unit, saved)
    // A failed unit needs the owner; a worker following a hash is not interrupted.
    h.states["sealdraw-worker-b.service"] = "failed"
    await assert.rejects(deploy(h.cfg, h.cmd(), h.tar, h.sys), /needs the owner/)
    h.states["sealdraw-worker-b.service"] = "active"
    h.beat(h.units[2], { following: "e".repeat(64) })
    await assert.rejects(deploy(h.cfg, h.cmd(), h.tar, h.sys), /unconfirmed transaction/)
    h.beat(h.units[2])
    h.beats[h.units[1].heartbeat] = JSON.stringify({ pin: P1X, ms: h.sys.now() - 120_000, running: true })
    await assert.rejects(deploy(h.cfg, h.cmd(), h.tar, h.sys), /no fresh heartbeat/)
    h.beat(h.units[1])
    // A changed archive.
    await assert.rejects(deploy(h.cfg, h.cmd({ digest: "0".repeat(64) }), h.tar, h.sys), /archive digest/)
    const bad = Buffer.from(JSON.stringify([{ type: "other", name: "off-chain/package-lock.json" }]))
    await assert.rejects(deploy(h.cfg, h.cmd({ digest: createHash("sha256").update(bad).digest("hex") }), bad, h.sys), /entry type/)
    assert.equal(existsSync(join(h.root, "releases", SHA)), false)
    // A release without the built blueprint would only fail after the switch: refused before it.
    const noBlueprint = Buffer.from(JSON.stringify([{ type: "file", name: "off-chain/package-lock.json", content: "{}" }]))
    await assert.rejects(deploy(h.cfg, h.cmd({ digest: createHash("sha256").update(noBlueprint).digest("hex") }), noBlueprint, h.sys), /built blueprint/)
    assert.equal(existsSync(join(h.root, "releases", SHA)), false)
    // Nothing was restarted by any refusal, and the lock was released each time.
    assert.deepEqual(h.calls, [])
    assert.equal(readlinkSync(join(h.root, "current")), "releases/" + SHA0)
    assert.equal(existsSync(join(h.root, "deploy.lock")), false)
  } finally { h.cleanup() }
})

test("host deploys: workers stop first, services restart, only running units come back; idempotent", async () => {
  const h = host({ workerState: "inactive" })
  try {
    adopt(h.cfg, SHA0, h.sys)
    const r = await deploy(h.cfg, h.cmd(), h.tar, h.sys)
    assert.deepEqual(r, { result: "deployed", sha: SHA, previous: SHA0 })
    assert.equal(readlinkSync(join(h.root, "current")), "releases/" + SHA)
    // The V2 worker the owner left stopped stays stopped.
    assert.deepEqual(h.calls, [
      "run npm ci --ignore-scripts in /releases/" + SHA,
      "stop sealdraw-worker-a.service", "restart sealdraw-service.service", "start sealdraw-worker-a.service",
    ])
    assert.equal(JSON.parse(readFileSync(join(h.root, "releases", SHA, ".sealdraw-deployed"), "utf8")).previous, SHA0)
    assert.deepEqual(await deploy(h.cfg, h.cmd(), h.tar, h.sys), { result: "unchanged", sha: SHA })
    assert.equal(status(h.cfg, h.sys).current, SHA)
    // Manual rollback names the release it replaces.
    await assert.rejects(rollback(h.cfg, { expected: SHA0 }, h.sys), /expected/)
    assert.equal((await rollback(h.cfg, { expected: SHA }, h.sys)).sha, SHA0)
    assert.equal(readlinkSync(join(h.root, "current")), "releases/" + SHA0)
    assert.equal(readFileSync(join(h.root, "history.jsonl"), "utf8").trim().split("\n").length, 3)
    // Deploying the same commit again after the rollback reuses its marked release:
    // no extract, no prepare; the dry run accepts it too.
    assert.equal(checkRelease(h.cfg, h.cmd(), h.tar, h.sys).result, "checked")
    h.calls.length = 0
    assert.deepEqual(await deploy(h.cfg, h.cmd(), h.tar, h.sys), { result: "deployed", sha: SHA, previous: SHA0 })
    assert.equal(readlinkSync(join(h.root, "current")), "releases/" + SHA)
    assert(!h.calls.some((c) => c.startsWith("run ")), "a reused release is not prepared again")
    // An unmarked directory with the same name is never adopted by a deploy.
    await rollback(h.cfg, { expected: SHA }, h.sys)
    rmSync(join(h.root, "releases", SHA, ".sealdraw-deployed"))
    await assert.rejects(deploy(h.cfg, h.cmd(), h.tar, h.sys), /already exists/)
    assert.throws(() => checkRelease(h.cfg, h.cmd(), h.tar, h.sys), /already exists/)
  } finally { h.cleanup() }
})

test("host keeps a reused release that fails its health check, and restores the previous one", async () => {
  const h = host()
  try {
    adopt(h.cfg, SHA0, h.sys)
    await deploy(h.cfg, h.cmd(), h.tar, h.sys)
    await rollback(h.cfg, { expected: SHA }, h.sys)
    h.setHealthy((target) => target === "releases/" + SHA0)
    await assert.rejects(deploy(h.cfg, h.cmd(), h.tar, h.sys), /rolled back to/)
    assert.equal(readlinkSync(join(h.root, "current")), "releases/" + SHA0)
    assert.equal(existsSync(join(h.root, "releases", SHA, ".sealdraw-deployed")), true)
  } finally { h.cleanup() }
})

test("host rolls back automatically when the new release does not serve the pins or a worker loses readiness", async () => {
  const h = host()
  try {
    adopt(h.cfg, SHA0, h.sys)
    h.setHealthy((target) => target === "releases/" + SHA0)
    await assert.rejects(deploy(h.cfg, h.cmd(), h.tar, h.sys), /rolled back to/)
    assert.equal(readlinkSync(join(h.root, "current")), "releases/" + SHA0)
    assert.equal(existsSync(join(h.root, "releases", SHA)), false)
    // A worker that was funded before must be funded after.
    h.setHealthy(() => true)
    const restart = h.sys.systemctl
    h.sys.systemctl = (verb, n) => {
      restart(verb, n)
      if (n === "sealdraw-worker-b.service" && verb === "start" && readlinkSync(join(h.root, "current")) === "releases/" + SHA) h.beat(h.units[2], { funded: false })
    }
    await assert.rejects(deploy(h.cfg, h.cmd(), h.tar, h.sys), /rolled back/)
    assert.equal(readlinkSync(join(h.root, "current")), "releases/" + SHA0)
  } finally { h.cleanup() }
})

test("host config: loopback services, workers only for configured pins", () => {
  const ok = { root: "/srv/sd", unitDir: "/etc/systemd/system", pins: { current: P2, legacy: [P1] },
    units: [{ name: "a.service", sha256: "0".repeat(64), kind: "service", context: "http://127.0.0.1:18793/api/v1/context" }] }
  checkConfig(ok)
  assert.throws(() => checkConfig({ ...ok, units: [{ ...ok.units[0], context: "https://sealdraw.vercel.app/api/v1/context" }] }), /loopback/)
  assert.throws(() => checkConfig({ ...ok, units: [{ ...ok.units[0], kind: "worker", pin: "f".repeat(64), heartbeat: "/hb" }] }), /worker/)
  assert.throws(() => checkConfig({ ...ok, root: "srv" }), /paths/)
  assert.throws(() => checkConfig({ ...ok, units: [{ ...ok.units[0], name: "../x.service" }] }), /unit/)
})

test("host templates: isolated users and secrets, sudoers and deploy.json agree, forced command only", () => {
  const read = (p) => readFileSync(new URL("./host/" + p, import.meta.url), "utf8")
  const fill = (t) => t.replaceAll("@PIN@", P2).replaceAll("@SHA256_OF_INSTALLED_UNIT@", "0".repeat(64)).replaceAll("@NODE@", "/usr/bin/node").replaceAll("@NPM@", "/usr/bin/npm")
  const cfg = checkConfig(JSON.parse(fill(read("deploy.example.json"))))
  // V3 is the only release: no legacy pin, one service, one worker on the current pin.
  assert.deepEqual(cfg.pins, { current: P2, legacy: [] })
  const units = Object.fromEntries(cfg.units.map((u) => [u.name, u]))
  assert.deepEqual(Object.keys(units).sort(), ["sealdraw-service.service", "sealdraw-worker.service"])
  assert.equal(units["sealdraw-service.service"].context, "http://127.0.0.1:18794/api/v1/context")
  assert.deepEqual([units["sealdraw-worker.service"].pin, units["sealdraw-worker.service"].heartbeat], [P2, "/run/sealdraw-worker/heartbeat.json"])
  // Retired units are gone from the templates.
  for (const old of ["sealdraw-releases.service", "sealdraw-participant-v1.service", "sealdraw-worker-v1.service", "sealdraw-worker-v2.service"])
    assert(!existsSync(new URL("./host/" + old, import.meta.url)), old)
  const user = (t) => /^User=(\S+)$/m.exec(t)?.[1]
  const users = new Set()
  for (const name of Object.keys(units)) {
    const t = read(name)
    assert.match(t, /^WorkingDirectory=\/srv\/sealdraw\/current\/off-chain$/m, name)
    for (const line of ["NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=yes", "PrivateTmp=yes", "CapabilityBoundingSet=", "UMask=0077", "StateDirectoryMode=0700", "Restart=on-failure"])
      assert.match(t, new RegExp("^" + line + "$", "m"), name + " " + line)
    assert(!/MemoryDenyWriteExecute/.test(t), "node needs a JIT")
    assert(!/^(User=root|DynamicUser)/m.test(t), name)
    // Secrets arrive as systemd credentials for this unit only; never inline, never a shared path.
    assert(!/(mnemonic|api_key|secret|token)\s*=/i.test(t.replace(/^#.*$/gm, "")), name)
    for (const [, cred, src] of t.matchAll(/^LoadCredential=([^:]+):(\S+)$/gm)) {
      assert.match(src, /^\/etc\/sealdraw\/credentials\/[a-z0-9-]+\/[a-z.]+$/)
      assert(t.includes("/run/credentials/" + name + "/" + cred), name + " uses its own credential " + cred)
    }
    users.add(user(t))
  }
  assert.equal(users.size, 2, "one user per role")
  const svc = read("sealdraw-service.service"), wk = read("sealdraw-worker.service")
  // The sources import .ts modules: without the tsx loader a unit crashes at startup.
  assert.match(svc, /^ExecStart=@NODE@ --import tsx src\/seal-draw\/host\/service\.mjs @MODE@$/m)
  assert.match(wk, /^ExecStart=@NODE@ --import tsx src\/seal-draw\/host\/worker-service\.mjs run$/m)
  assert.equal(user(svc), "sealdraw-svc")
  assert.equal(user(wk), "sealdraw-worker")
  assert(!/MNEMONIC|credentials\/worker/.test(svc.replace(/^#.*$/gm, "")), "the service holds no wallet key")
  assert(!/credentials\/service/.test(wk), "the worker never reads the route secret")
  // Both read the one heartbeat path the deployer checks.
  for (const t of [svc, wk]) assert.match(t, /^Environment=SD_WORKER_HEARTBEAT=\/run\/sealdraw-worker\/heartbeat\.json$/m)
  assert.match(wk, /^Environment=SD_WORKER_LOCKS=\/run\/sealdraw-locks$/m)
  assert.match(wk, /^Environment=SD_PROVER_PYTHON=\/usr\/local\/lib\/sealdraw\/vdf\/bin\/python3$/m)
  // Proofs run as detached children that must outlive a deploy restart (worker/prover.mjs).
  assert.match(wk, /^KillMode=process$/m)
  assert(!/^KillMode=/m.test(svc), "the service keeps the default KillMode")
  // sudoers: exactly the verbs host.mjs uses on exactly the adopted units.
  const sudo = read("sudoers-sealdraw-deploy").replace(/^#.*$/gm, "")
  const granted = [...sudo.matchAll(/\/usr\/bin\/systemctl (\w+) (\S+?\.service)/g)].map(([, v, n]) => v + " " + n).sort()
  const needed = cfg.units.flatMap((u) => u.kind === "service" ? ["restart " + u.name] : ["stop " + u.name, "start " + u.name]).sort()
  assert.deepEqual(granted, needed)
  assert(!/ALL\s*$|\*|sh\b|bash|systemctl\s+(edit|enable|disable|daemon|set-|mask)/m.test(sudo.replace(/NOPASSWD: SEALDRAW_UNITS/, "")))
  // One key, restricted to host.mjs.
  const ak = read("authorized_keys-sealdraw-deploy").split("\n").filter((l) => l && !l.startsWith("#"))
  assert.deepEqual(ak, ['restrict,command="@NODE@ /usr/local/lib/sealdraw/host.mjs" @DEPLOY_PUBLIC_KEY_LINE@'])
  // The env example carries names and placeholders only, and no path a unit owns.
  const env = read("env.example")
  assert(!/^\s*[A-Z_]*(MNEMONIC|API_KEY|SECRET|TOKEN|PASSWORD)[A-Z_]*=/m.test(env))
  assert(!/^(SD_STATE|SD_PROVIDER|SD_WORKER_HEARTBEAT|SD_WORKER_LOCKS|SEALDRAW_ROUTE_FILE)=/m.test(env))
  assert.match(read("tmpfiles-sealdraw.conf"), /^d \/run\/sealdraw-locks\s+1770 root\s+sealdraw-workers/m)
})

test("verify-host.sh is read-only and never reads a credential", () => {
  const sh = readFileSync(new URL("./host/verify-host.sh", import.meta.url), "utf8")
  const code = sh.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n")
  // The sudoers allowlist pattern is data (a regex of permitted sudoers lines), not a command:
  // pin it exactly, then scan everything else.
  const SUDO_DATA = String.raw`allowed='^(Defaults:sealdraw-deploy .*|Cmnd_Alias SEALDRAW_UNITS = \\|  /usr/bin/systemctl (restart|stop|start) sealdraw-[a-z0-9-]+\.service(, \\)?|sealdraw-deploy ALL=\(root\) NOPASSWD: SEALDRAW_UNITS)$'`
  assert.equal(code.split("\n").filter((l) => l.startsWith("allowed=")).join("\n"), SUDO_DATA)
  // A `need` description (its first argument) is only ever printed, never run:
  // pin the three helpers, and require descriptions to hold no command
  // substitution, so only literal text and plain $variables are skipped by the scan.
  assert.match(code, /^pass\(\) \{ printf 'PASS %s\\n' "\$\*"; \}$/m)
  assert.match(code, /^fail\(\) \{ printf 'FAIL %s\\n' "\$\*"; fails=\$\(\(fails \+ 1\)\); \}$/m)
  assert.match(code, /^need\(\) \{ if eval "\$2"; then pass "\$1"; else fail "\$1"; fi \}$/m)
  const DESC = /\bneed "((?:[^"\\]|\\.)*)"/g
  const descs = [...code.matchAll(DESC)].map((m) => m[1])
  assert(descs.length > 20, "descriptions found")
  for (const d of descs) assert(!/\$\(|`/.test(d), "description runs a command: " + d)
  // Every finding, each naming the text it matched. Empty means read-only.
  const violations = (text) => {
    const cmds = text.split("\n").filter((l) => !l.startsWith("allowed=")).join("\n").replace(DESC, 'need ""')
    const found = []
    const hit = (label, re) => { const m = re.exec(cmds); if (m) found.push(label + ": " + JSON.stringify(cmds.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30))) }
    hit("write command", /\b(rm|mv|cp|install|chmod|chown|chgrp|mkdir|rmdir|ln|touch|tee|truncate|dd|useradd|usermod|kill|pkill|reboot)\b/)
    hit("state-changing command", /\bsed\s+-i|systemd-(tmpfiles|sysusers)\b|host\.mjs"?\s+adopt|(^|[\s;|&(])(git|npm|curl|ssh|scp)\s/m)
    // systemctl: an allowlist of read-only verbs, stricter than any list of forbidden ones.
    for (const [, v] of cmds.matchAll(/\bsystemctl\s+(\S+)/g))
      if (!["is-active", "is-enabled", "--version", "list-units"].includes(v)) found.push("systemctl verb: " + v)
    return found
  }
  assert.deepEqual(violations(code), [])
  assert(/\bsystemctl\s+is-active/.test(code), "the scan sees the real systemctl calls")
  // The description exemption hides nothing that runs: the same words as a command are caught,
  // including inside need's evaluated second argument.
  for (const bad of ["systemctl restart sealdraw-service.service", "need \"x\" 'systemctl stop sealdraw-worker.service'",
    "need \"x\" \"systemctl start sealdraw-worker.service\"", "systemctl disable sealdraw-worker-v1.service", "rm -f /srv/sealdraw/current", "sed -i s/a/b/ /etc/sealdraw/deploy.json",
    "need \"ok\" 'node /usr/local/lib/sealdraw/host.mjs adopt x'", "systemd-tmpfiles --create", "ssh host status"])
    assert.notDeepEqual(violations(code + "\n" + bad), [], bad)
  assert.deepEqual(violations(code + "\nneed \"systemctl restart is only a word here\" '[[ 1 == 1 ]]'"), [])
  // Every `>` in the script (commands, quoted code and descriptions alike) is either
  // `>/dev/null` or the stderr merge `2>&1`. No comparison, arrow or other target exists.
  const gt = (text) => {
    const rest = text.replace(/2>&1/g, "").replace(/>\/dev\/null(?=[\s'";|)]|$)/gm, "")
    return [...rest.matchAll(/>/g)].map((m) => JSON.stringify(rest.slice(Math.max(0, m.index - 30), m.index + 30)))
  }
  assert.deepEqual(gt(code), [], "unexpected >")
  assert(code.split(">/dev/null").length - 1 >= 8, "the scan sees the real /dev/null redirects")
  for (const bad of ["echo x > /etc/sealdraw/deploy.json", "echo x >>/srv/sealdraw/history.jsonl", "need \"x\" 'printf y >/srv/sealdraw/current'",
    "need \"a > b\" '[[ 1 ]]'", "(( 2 >= 1 ))", ">/dev/null.bak true", "cat <<<x >&2"])
    assert.notDeepEqual(gt(code + "\n" + bad), [], bad)
  // Credentials are checked by stat and -ef only; no command reads their bytes.
  for (const line of code.split("\n").filter((l) => l.includes("/etc/sealdraw/credentials")))
    assert(!/\b(cat|cmp|diff|head|tail|less|more|grep|sed|awk|sha256sum|md5sum|xxd|od|base64|source|\.)\s+\S*credentials/.test(line), line)
  // Wrong arguments are refused rather than ignored.
  assert.match(sh, /--before-worker-funding\) PRE=1 ;;/)
})

test("workflow: opt-in, read-only token, pinned actions, pinned host key, no chain or wallet actions", () => {
  const read = (p) => readFileSync(new URL("../../" + p, import.meta.url), "utf8")
  const wf = read(".github/workflows/sealdraw-deploy.yml"), sh = read(".github/scripts/vps-deploy.sh")
  assert.match(wf, /permissions:\n  contents: read\n/)
  assert.match(wf, /if: vars\.SEALDRAW_DEPLOY == 'enabled'/)
  assert.match(wf, /group: lotbill-seal-preview\n  cancel-in-progress: false/)
  for (const [, ref] of wf.matchAll(/uses: [^@\s]+@(\S+)/g)) assert.match(ref, /^[0-9a-f]{40}$/)
  assert(!/pull_request|ssh-keyscan|StrictHostKeyChecking=(no|accept-new)/.test(wf + sh))
  assert.match(sh, /StrictHostKeyChecking=yes/)
  assert.match(sh, /IdentityAgent=none/)
  // No setup, funding, splitter, key or approval reaches CI: the host holds those.
  // Release setup (setup, sign, submit, verify, worker funding) is an owner procedure, never CI.
  for (const text of [wf, sh]) assert(!/setup\.mjs|sign\.mjs|submit\.mjs|verify\.mjs|keygen|splitter|s0-sign|worker-all|submitTx|mnemonic|SD_APPROVE|SD_WORKER_|--funding|cardano-cli|PROVIDER/i.test(text))
  // One explicit source per value (plan.mjs header). The stage is decided once, in the plan job.
  assert.equal(wf.match(/SEALDRAW_DEPLOY_MODE: \$\{\{ vars\.SEALDRAW_DEPLOY_MODE \}\}/g)?.length, 1)
  const job = (name, next) => wf.slice(wf.indexOf("\n  " + name + ":"), next ? wf.indexOf("\n  " + next + ":") : undefined)
  const planJob = job("plan", "vps"), vpsJob = job("vps", "app"), appJob = job("app")
  // Plan job: pins, no connection settings, no key.
  assert.match(planJob, /environment: sealdraw-deploy-plan/)
  assert.match(planJob, /SEALDRAW_PUBLIC_PIN: \$\{\{ vars\.SEALDRAW_PUBLIC_PIN \}\}/)
  assert(!/SEALDRAW_VPS_|secrets\./.test(planJob), "plan job reads no VPS setting or secret")
  for (const o of ["action", "sha", "pin", "legacy", "expected"]) assert.match(planJob, new RegExp(`\\n      ${o}: \\$\\{\\{ steps\\.plan\\.outputs\\.${o} \\}\\}`), o)
  // VPS job: plan outputs and its own environment only; the only job with the deploy key.
  assert.match(vpsJob, /environment: sealdraw-vps/)
  for (const [k, o] of [["ACTION", "action"], ["SHA", "sha"], ["PIN", "pin"], ["LEGACY", "legacy"], ["EXPECTED", "expected"]])
    assert.match(vpsJob, new RegExp(`PLAN_${k}: \\$\\{\\{ needs\\.plan\\.outputs\\.${o} \\}\\}`), k)
  assert(!/SEALDRAW_PUBLIC_|SEALDRAW_DEPLOY|INPUT_|inputs\./.test(vpsJob), "vps job takes pins and action only from plan outputs")
  for (const k of ["SEALDRAW_VPS_HOST", "SEALDRAW_VPS_USER", "SEALDRAW_VPS_KNOWN_HOSTS"]) assert.match(vpsJob, new RegExp(`${k}: \\$\\{\\{ vars\\.${k} \\}\\}`))
  assert.equal(wf.match(/secrets\.SEALDRAW_VPS_DEPLOY_KEY/g)?.length, 1)
  assert(vpsJob.includes("secrets.SEALDRAW_VPS_DEPLOY_KEY"))
  assert.match(sh, /action="\$\(node lace-hosting\/deploy\/plan\.mjs vps-action\)"/)
  assert(!/INPUT_ACTION|INPUT_RELEASE_SHA|SEALDRAW_PUBLIC_/.test(sh))
  // App job: the plan's pins must still equal sealdraw-app's own (public-site.sh checks).
  assert.match(appJob, /environment: sealdraw-app/)
  assert.match(appJob, /REVIEWED_PIN: \$\{\{ needs\.plan\.outputs\.pin \}\}/)
  assert.match(appJob, /SEALDRAW_PUBLIC_PIN: \$\{\{ vars\.SEALDRAW_PUBLIC_PIN \}\}/)
  assert.match(read(".github/scripts/public-site.sh"), /\$REVIEWED_PIN != "\$\{SEALDRAW_PUBLIC_PIN:-\}"/)
  assert.match(wf, /options: \[check, deploy, rollback\]/)
  assert.deepEqual(VPS_PATHS, ["blueprint", "lace-hosting", "off-chain", "seal-draw-web/scripts/release-pins.mjs"])
  // A clean checkout has no blueprint: each job builds it with the pinned Aiken and checks the pins first.
  const validate = wf.slice(wf.indexOf("\n  validate:"), wf.indexOf("\n  plan:"))
  const vps = wf.slice(wf.indexOf("\n  vps:"), wf.indexOf("\n  app:"))
  for (const [text, later] of [[validate, "npm --prefix off-chain test"], [vps, "bash .github/scripts/vps-deploy.sh"]]) {
    for (const step of ["@aiken-lang/aiken@1.1.24", "aiken --version | grep -F '1.1.24'", "just -f on-chain/Justfile build", "node lace-hosting/deploy/blueprint-pins.mjs blueprint/plutus.json"])
      assert(text.includes(step) && text.indexOf(step) < text.indexOf(later), step)
  }
  assert(sh.indexOf("blueprint-pins.mjs blueprint/plutus.json") < sh.indexOf("tar --append") && sh.indexOf("tar --append") < sh.indexOf("sha256sum"))
  // The manual release is unchanged and remains the default path.
  assert.match(read(".github/workflows/seal-preview.yml"), /if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' && inputs\.release_sha == github\.sha/)
})
