// Automatic deployment (lace-hosting/deploy): CI plan, host deployer and the
// workflow's static guarantees. Offline: temp directories and a fake host.
import { strict as assert } from "node:assert"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { deployPlan, knownHosts, remoteCommand, surfaces, VPS_PATHS } from "./plan.mjs"
import { adopt, checkConfig, checkEntries, deploy, digestOf, parseCommand, rollback, status } from "./host.mjs"
import { checkBlueprint, VALIDATOR_PINS } from "./blueprint-pins.mjs"

const P1 = "243baca2e6c5ea261d584a32afdd81b4072efbf809211616cb155bfd64c16b0d"
const SHA = "a".repeat(40), SHA2 = "b".repeat(40), SHA0 = "c".repeat(40)
const KEY = "AAAAC3NzaC1lZDI1NTE5AAAAI" + "Q".repeat(43)
const HOST = "ops.sealdraw.example"
const dep2 = { id: "dep-2", policy: "p2", scriptHex: "", factoryHex: "", factoryUnit: "", scriptRefs: ["x#0"], preset: { id: "2" } }
const P2 = digestOf(dep2)
const dep1 = { id: "dep-1", policy: "p1", scriptHex: "", factoryHex: "", factoryUnit: "", scriptRefs: ["y#0"], preset: { id: "1" } }
const P1X = digestOf(dep1)

const base = {
  SEALDRAW_DEPLOY: "enabled", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_SHA: SHA, MAIN_HEAD: SHA,
  SEALDRAW_DEPLOY_SURFACES: "app,vps,reviewer", SEALDRAW_PUBLIC_PIN: P2, SEALDRAW_PUBLIC_LEGACY_PINS: P1,
  SEALDRAW_VPS_HOST: HOST, SEALDRAW_VPS_USER: "sealdraw-deploy", SEALDRAW_VPS_KNOWN_HOSTS: `${HOST} ssh-ed25519 ${KEY}`,
}

test("deploy plan: off by default, main tip only, fixed order, approved pins, pinned host key", () => {
  assert.deepEqual(deployPlan({ ...base, SEALDRAW_DEPLOY: "" }).deploy, false)
  const p = deployPlan(base)
  assert.deepEqual(p.surfaces, ["vps", "reviewer", "app"])
  assert.equal(p.pin, P2)
  assert.deepEqual(p.legacy, [P1])
  assert.equal(p.smokeArgs, "")
  assert.throws(() => deployPlan({ ...base, MAIN_HEAD: SHA2 }), /advanced/)
  assert.throws(() => deployPlan({ ...base, GITHUB_REF: "refs/heads/x" }), /main/)
  assert.throws(() => deployPlan({ ...base, GITHUB_EVENT_NAME: "pull_request" }), /event/)
  // The pilot can never be dropped while V2 is current.
  assert.throws(() => deployPlan({ ...base, SEALDRAW_PUBLIC_LEGACY_PINS: "" }), /retained/)
  assert.throws(() => deployPlan({ ...base, SEALDRAW_PUBLIC_PIN: "" }), /legacy pins need a current pin/)
  assert.throws(() => deployPlan({ ...base, SEALDRAW_PUBLIC_PIN: "", SEALDRAW_PUBLIC_LEGACY_PINS: "", SEALDRAW_DEPLOY_SURFACES: "app" }), /PIN required/)
  assert.equal(deployPlan({ ...base, SEALDRAW_PUBLIC_PIN: "", SEALDRAW_PUBLIC_LEGACY_PINS: "", SEALDRAW_DEPLOY_SURFACES: "reviewer" }).deploy, true)
  assert.throws(() => deployPlan({ ...base, SEALDRAW_SMOKE_MODE: "loose" }), /SMOKE_MODE/)
  assert.equal(deployPlan({ ...base, SEALDRAW_SMOKE_MODE: "open" }).smokeArgs, "--open")
  assert.throws(() => deployPlan({ ...base, SEALDRAW_VPS_USER: "root" }), /non-root/)
  assert.throws(() => deployPlan({ ...base, SEALDRAW_VPS_HOST: "203.0.113.4" }), /DNS name/)
  for (const bad of ["", "", "vps,vps", "vps,worker"]) assert.throws(() => surfaces(bad))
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
  assert.deepEqual(parseCommand(remoteCommand(deployPlan(base), digest)), { verb: "deploy", sha: SHA, digest, pin: P2, legacy: [P1] })
  assert.throws(() => deployPlan({ ...d, INPUT_ACTION: "setup" }), /deploy or rollback/)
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
    { name: "sealdraw-releases.service", kind: "service", context: "http://127.0.0.1:18793/api/v1/context" },
    { name: "sealdraw-worker-pilot.service", kind: "worker", pin: P1X, heartbeat: join(root, "hb-pilot.json") },
    { name: "sealdraw-worker-v2.service", kind: "worker", pin: P2, heartbeat: join(root, "hb-v2.json") },
  ]
  for (const u of units) {
    writeFileSync(join(unitDir, u.name), unitText(u.name))
    u.sha256 = createHash("sha256").update(unitText(u.name)).digest("hex")
  }
  const cfg = checkConfig({ root, unitDir, pins, units, healthSeconds: 30, prepare: [["npm", "ci", "--ignore-scripts"]] })
  let clock = 1_800_000_000_000
  const calls = []
  const states = { "sealdraw-releases.service": "active", "sealdraw-worker-pilot.service": "active", "sealdraw-worker-v2.service": workerState }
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
    h.states["sealdraw-worker-v2.service"] = "failed"
    await assert.rejects(deploy(h.cfg, h.cmd(), h.tar, h.sys), /needs the owner/)
    h.states["sealdraw-worker-v2.service"] = "active"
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
      "stop sealdraw-worker-pilot.service", "restart sealdraw-releases.service", "start sealdraw-worker-pilot.service",
    ])
    assert.equal(JSON.parse(readFileSync(join(h.root, "releases", SHA, ".sealdraw-deployed"), "utf8")).previous, SHA0)
    assert.deepEqual(await deploy(h.cfg, h.cmd(), h.tar, h.sys), { result: "unchanged", sha: SHA })
    assert.equal(status(h.cfg, h.sys).current, SHA)
    // Manual rollback names the release it replaces.
    await assert.rejects(rollback(h.cfg, { expected: SHA0 }, h.sys), /expected/)
    assert.equal((await rollback(h.cfg, { expected: SHA }, h.sys)).sha, SHA0)
    assert.equal(readlinkSync(join(h.root, "current")), "releases/" + SHA0)
    assert.equal(readFileSync(join(h.root, "history.jsonl"), "utf8").trim().split("\n").length, 3)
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
      if (n === "sealdraw-worker-v2.service" && verb === "start" && readlinkSync(join(h.root, "current")) === "releases/" + SHA) h.beat(h.units[2], { funded: false })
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
  for (const text of [wf, sh]) assert(!/setup\.mjs|splitter|mnemonic|SD_APPROVE|SD_WORKER_|--funding|cardano-cli|PROVIDER/i.test(text))
  assert.deepEqual(VPS_PATHS, ["blueprint", "lace-hosting", "off-chain", "seal-draw-web/scripts/release-pins.mjs"])
  // A clean checkout has no blueprint: each job builds it with the pinned Aiken and checks the pins first.
  const validate = wf.slice(wf.indexOf("\n  validate:"), wf.indexOf("\n  plan:"))
  const vps = wf.slice(wf.indexOf("\n  vps:"), wf.indexOf("\n  reviewer:"))
  for (const [text, later] of [[validate, "npm --prefix off-chain test"], [vps, "bash .github/scripts/vps-deploy.sh"]]) {
    for (const step of ["@aiken-lang/aiken@1.1.24", "aiken --version | grep -F '1.1.24'", "just -f on-chain/Justfile build", "node lace-hosting/deploy/blueprint-pins.mjs blueprint/plutus.json"])
      assert(text.includes(step) && text.indexOf(step) < text.indexOf(later), step)
  }
  assert(sh.indexOf("blueprint-pins.mjs blueprint/plutus.json") < sh.indexOf("tar --append") && sh.indexOf("tar --append") < sh.indexOf("sha256sum"))
  // The manual release is unchanged and remains the default path.
  assert.match(read(".github/workflows/seal-preview.yml"), /if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' && inputs\.release_sha == github\.sha/)
})
