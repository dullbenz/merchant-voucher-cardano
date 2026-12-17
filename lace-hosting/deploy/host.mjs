// SealDraw VPS deployer: the SSH forced command for the CI deploy key.
//
// Installed once by the owner (root-owned, outside every release directory)
// and never updated by CI. It only uses node: built-ins, so nothing from an
// unverified release runs before that release is checked.
//
// What it will do, and nothing else:
//   status                                    print current release, pins, unit states
//   check <sha> <tar sha256> <pin> <legacy>   dry run: every deploy check on the tar from stdin
//                                             (pins, units, heartbeats, digest, entries); it
//                                             extracts, switches and restarts nothing
//   deploy <sha> <tar sha256> <pin> <legacy>  install a git-archive tar from stdin,
//                                             switch `current`, restart adopted units,
//                                             health-check, roll back on failure
//   rollback <expected current sha>           switch back to the previous deployed release
// Locally only (refused over SSH): adopt <sha>  mark an owner-installed release as deployed.
//
// It never reads or writes keys, provider settings, manifests or ledgers,
// never runs setup, funding, signing or submission, never changes a unit file,
// pins, Caddy or which units run, and never starts a unit the owner stopped.
// See lace-hosting/deploy/README.md.
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import {
  appendFileSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs"
import { isAbsolute, join } from "node:path"
import { pathToFileURL } from "node:url"

export const CONFIG_PATH = "/etc/sealdraw/deploy.json"
const SHA = /^[0-9a-f]{40}$/
const HASH = /^[0-9a-f]{64}$/
const UNIT = /^[a-z0-9][a-z0-9@._-]*\.service$/
const LOOPBACK = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/api\/v1\/context$/
const MARKER = ".sealdraw-deployed"
export const FRESH_MS = 90_000

const fail = (m) => { throw new Error(m) }
const check = (ok, m) => { if (!ok) fail(m) }

/** Strict comma list of pins; "-" is the empty list. */
export function pinList(s) {
  if (s === "-" || s === "") return []
  const list = s.split(",")
  check(list.every((p) => HASH.test(p)) && new Set(list).size === list.length, "legacy pins")
  return list
}

/** SSH_ORIGINAL_COMMAND grammar. Anything else is refused. */
export function parseCommand(s) {
  const w = String(s ?? "").trim().split(/\s+/)
  if (w.length === 1 && w[0] === "status") return { verb: "status" }
  if ((w[0] === "deploy" || w[0] === "check") && w.length === 5) {
    check(SHA.test(w[1]) && HASH.test(w[2]) && HASH.test(w[3]), w[0] + " arguments")
    const legacy = pinList(w[4])
    check(!legacy.includes(w[3]), "legacy pin equals current")
    return { verb: w[0], sha: w[1], digest: w[2], pin: w[3], legacy }
  }
  if (w[0] === "rollback" && w.length === 2 && SHA.test(w[1])) return { verb: "rollback", expected: w[1] }
  fail("command refused")
}

/** Owner-written configuration. Root-owned and not writable by anyone else. */
export function checkConfig(c) {
  check(c && typeof c === "object", "config")
  check(isAbsolute(c.root ?? "") && isAbsolute(c.unitDir ?? ""), "config paths")
  check(HASH.test(c.pins?.current ?? "") && Array.isArray(c.pins.legacy), "config pins")
  pinList(c.pins.legacy.join(","))
  check(Array.isArray(c.units) && c.units.length > 0, "config units")
  const names = new Set()
  for (const u of c.units) {
    check(UNIT.test(u.name) && !names.has(u.name) && HASH.test(u.sha256), "unit " + u.name)
    names.add(u.name)
    if (u.kind === "service") check(LOOPBACK.test(u.context ?? ""), "service context must be loopback")
    else if (u.kind === "worker") check(HASH.test(u.pin ?? "") && isAbsolute(u.heartbeat ?? "") &&
      [c.pins.current, ...c.pins.legacy].includes(u.pin), "worker " + u.name)
    else fail("unit kind")
  }
  check(Array.isArray(c.prepare ?? []) && (c.prepare ?? []).every((a) => Array.isArray(a) && a.length > 0 && a.every((x) => typeof x === "string")), "prepare")
  return { maxBytes: 64 * 1024 * 1024, keep: 3, healthSeconds: 180, prepare: [], ...c }
}

export function loadConfig(path = CONFIG_PATH, { requireRoot = true } = {}) {
  const st = lstatSync(path)
  check(st.isFile() && (st.mode & 0o022) === 0 && (!requireRoot || st.uid === 0), "config must be a root-owned file writable only by root")
  return checkConfig(JSON.parse(readFileSync(path, "utf8")))
}

// ---- release directory state ---------------------------------------------------------

const releasesDir = (cfg) => join(cfg.root, "releases")
const currentLink = (cfg) => join(cfg.root, "current")

function marker(cfg, sha) {
  const p = join(releasesDir(cfg), sha, MARKER)
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null
}

/** The live release: `current` must be a symlink to releases/<sha> that this deployer marked. */
export function currentRelease(cfg) {
  const link = currentLink(cfg)
  check(existsSync(link) && lstatSync(link).isSymbolicLink(), "current is not a deployer symlink; adopt it first")
  const target = readlinkSync(link)
  const m = /^releases\/([0-9a-f]{40})$/.exec(target)
  check(m && marker(cfg, m[1]), "current release was not installed by this deployer; refusing to replace it")
  return m[1]
}

function pointCurrent(cfg, sha) {
  const tmp = currentLink(cfg) + ".next"
  if (existsSync(tmp) || isLink(tmp)) unlinkSync(tmp)
  symlinkSync("releases/" + sha, tmp)
  renameSync(tmp, currentLink(cfg))
}
const isLink = (p) => { try { return lstatSync(p).isSymbolicLink() } catch { return false } }

function history(cfg, entry) {
  appendFileSync(join(cfg.root, "history.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 })
}

function lock(cfg) {
  const p = join(cfg.root, "deploy.lock")
  writeFileSync(p, String(process.pid), { flag: "wx", mode: 0o600 })
  return () => unlinkSync(p)
}

/** A directory this deployer extracted, prepared and marked as deployed for exactly this commit. */
function reusable(cfg, sha) {
  const dir = join(releasesDir(cfg), sha)
  return existsSync(dir) && lstatSync(dir).isDirectory() && marker(cfg, sha)?.sha === sha
}

// ---- guards and health -----------------------------------------------------------------

const sorted = (v) => Array.isArray(v) ? v.map(sorted) : v && typeof v === "object"
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v
/** The V3 API manifest digest: same fields as service/manifest.ts manifestOf and adapters/wire.mjs pin. */
export function digestOf(d) {
  const { id, network, policy, scriptHex, factoryHex, factoryUnit, verifierHash, scriptRefs, preset } = d ?? {}
  return createHash("sha256").update(JSON.stringify(sorted({ id, network, policy, scriptHex, factoryHex, factoryUnit, verifierHash, scriptRefs, preset }))).digest("hex")
}

/** Unit files are exactly what the owner recorded and run code only through `current`. */
export function checkUnits(cfg, sys) {
  for (const u of cfg.units) {
    const text = sys.unitFile(join(cfg.unitDir, u.name))
    check(createHash("sha256").update(text).digest("hex") === u.sha256, "unit file changed outside the deployer: " + u.name)
    check(text.includes(join(cfg.root, "current") + "/"), "unit does not run from the current release: " + u.name)
  }
}

/** A service is healthy when it serves exactly the configured pins over loopback. */
export async function serviceHealthy(cfg, u, sys) {
  try {
    const c = await sys.fetchJson(u.context)
    if (!c?.identity?.ok || c.deployment?.manifestDigest !== cfg.pins.current || digestOf(c.deployment) !== cfg.pins.current) return false
    const served = c.legacyDeployments ?? []
    return cfg.pins.legacy.every((p) => {
      const f = served.filter((d) => d?.manifestDigest === p)
      return f.length === 1 && digestOf(f[0]) === p && !(f[0].capabilities ?? []).includes("create")
    })
  } catch { return false }
}

export function heartbeat(u, sys) {
  try {
    const b = JSON.parse(sys.readFile(u.heartbeat))
    const fresh = Number.isSafeInteger(b.ms) && b.ms <= sys.now() && sys.now() - b.ms < FRESH_MS
    return { fresh: fresh && b.pin === u.pin, running: b.running === true, funded: b.funded === true, following: b.following ?? null }
  } catch { return { fresh: false, running: false, funded: false, following: null } }
}

/** Worker health after a restart: at least as ready as before it. */
export function workerHealthy(u, before, sys) {
  const h = heartbeat(u, sys)
  return h.fresh && h.running && (!before.funded || h.funded)
}

async function waitHealthy(cfg, active, before, sys) {
  const deadline = sys.now() + cfg.healthSeconds * 1000
  for (;;) {
    let ok = true
    for (const u of active) {
      ok = u.kind === "service" ? await serviceHealthy(cfg, u, sys) : workerHealthy(u, before.get(u.name), sys)
      if (!ok) break
    }
    if (ok) return true
    if (sys.now() >= deadline) return false
    await sys.sleep(5000)
  }
}

/** Stop workers first (each finishes its tick on SIGTERM), then restart services, then start workers. */
function restart(active, sys) {
  const workers = active.filter((u) => u.kind === "worker"), services = active.filter((u) => u.kind === "service")
  for (const u of workers) sys.systemctl("stop", u.name)
  for (const u of services) sys.systemctl("restart", u.name)
  for (const u of workers) sys.systemctl("start", u.name)
}

/** Every precondition that must hold before anything changes. */
export function preflight(cfg, cmd, sys) {
  if (cmd.pin !== undefined) {
    check(cmd.pin === cfg.pins.current && cmd.legacy.length === cfg.pins.legacy.length &&
      cmd.legacy.every((p) => cfg.pins.legacy.includes(p)), "pins differ from the host configuration; pin changes are a manual owner step")
  }
  const from = currentRelease(cfg)
  checkUnits(cfg, sys)
  const states = new Map(cfg.units.map((u) => [u.name, sys.isActive(u.name)]))
  for (const [name, s] of states) check(s === "active" || s === "inactive", "unit " + name + " is " + s + "; needs the owner")
  const active = cfg.units.filter((u) => states.get(u.name) === "active")
  check(active.length > 0, "no adopted unit is running")
  const before = new Map(cfg.units.filter((u) => u.kind === "worker").map((u) => [u.name, heartbeat(u, sys)]))
  for (const u of active.filter((x) => x.kind === "worker")) {
    const h = before.get(u.name)
    check(h.fresh, "worker " + u.name + " has no fresh heartbeat")
    check(h.following === null, "worker " + u.name + " is following an unconfirmed transaction; retry later")
  }
  return { from, active, before }
}

// ---- verbs -------------------------------------------------------------------------------

/** Entries of a git-archive tar: regular files and directories only, relative, no `..`. */
export function checkEntries(entries) {
  check(entries.length > 0, "empty archive")
  for (const e of entries) {
    check(e.type === "file" || e.type === "dir", "archive entry type: " + e.name)
    check(e.name !== "" && !isAbsolute(e.name) && !e.name.split("/").includes("..") && !e.name.includes("\\"), "archive path: " + e.name)
  }
  check(entries.some((e) => e.name === "off-chain/package-lock.json"), "archive has no off-chain lockfile")
  // The worker and service load the built blueprint; without it they would only fail after the switch.
  check(entries.filter((e) => e.name === "blueprint/plutus.json" && e.type === "file").length === 1, "archive has no single built blueprint")
}

/**
 * Dry run of `deploy`: the same lock, preflight, size, digest and archive checks,
 * then it stops. No release directory, no `current` switch, no prepare, no restart.
 */
export function checkRelease(cfg, cmd, tar, sys) {
  const unlock = lock(cfg)
  try {
    const { from, active } = preflight(cfg, cmd, sys)
    check(tar.length > 0 && tar.length <= cfg.maxBytes, "archive size")
    check(createHash("sha256").update(tar).digest("hex") === cmd.digest, "archive digest")
    const file = join(cfg.root, "check-" + cmd.sha + ".tar")
    writeFileSync(file, tar, { mode: 0o600 })
    try { checkEntries(sys.list(file)) } finally { rmSync(file, { force: true }) }
    const exists = existsSync(join(releasesDir(cfg), cmd.sha))
    check(from === cmd.sha || !exists || reusable(cfg, cmd.sha), "release directory already exists")
    history(cfg, { at: sys.now(), action: "check", from, to: cmd.sha, result: "ok" })
    return { result: "checked", sha: cmd.sha, current: from, unchanged: from === cmd.sha,
      wouldRestart: from === cmd.sha ? [] : active.map((u) => u.name), changed: false }
  } finally { unlock() }
}

export async function deploy(cfg, cmd, tar, sys) {
  const unlock = lock(cfg)
  try {
    const { from, active, before } = preflight(cfg, cmd, sys)
    if (from === cmd.sha) return { result: "unchanged", sha: from }
    check(tar.length > 0 && tar.length <= cfg.maxBytes, "archive size")
    check(createHash("sha256").update(tar).digest("hex") === cmd.digest, "archive digest")
    const dir = join(releasesDir(cfg), cmd.sha)
    // A release this deployer installed, prepared and marked earlier (for example
    // before a rollback) is switched back to as it is: no extract, no prepare.
    const reuse = reusable(cfg, cmd.sha)
    check(reuse || !existsSync(dir), "release directory already exists")
    const file = join(cfg.root, "incoming-" + cmd.sha + ".tar")
    writeFileSync(file, tar, { mode: 0o600 })
    try {
      checkEntries(sys.list(file))
      if (!reuse) {
        mkdirSync(dir, { mode: 0o750 })
        sys.extract(file, dir)
        for (const [cmdName, ...args] of cfg.prepare) sys.run(cmdName, args, dir)
      }
    } catch (e) {
      // Nothing has switched yet: drop the unmarked directory so a retry starts clean.
      if (!reuse) rmSync(dir, { recursive: true, force: true })
      throw e
    } finally { rmSync(file, { force: true }) }

    pointCurrent(cfg, cmd.sha)
    restart(active, sys)
    if (await waitHealthy(cfg, active, before, sys)) {
      writeFileSync(join(dir, MARKER), JSON.stringify({ sha: cmd.sha, previous: from, at: new Date(sys.now()).toISOString(), pins: cfg.pins }), { mode: 0o640 })
      history(cfg, { at: sys.now(), action: "deploy", from, to: cmd.sha, result: "ok" })
      prune(cfg, [cmd.sha, from])
      return { result: "deployed", sha: cmd.sha, previous: from }
    }
    // Roll back: the previous release, the same units, the same checks.
    pointCurrent(cfg, from)
    restart(active, sys)
    const restored = await waitHealthy(cfg, active, before, sys)
    // A reused release was healthy once; keep it for the owner to inspect.
    if (restored && !reuse) rmSync(dir, { recursive: true, force: true })
    history(cfg, { at: sys.now(), action: "deploy", from, to: cmd.sha, result: restored ? "rolled-back" : "rollback-unhealthy" })
    fail(restored ? "new release unhealthy; rolled back to " + from : "new release unhealthy and the rollback is unhealthy; owner action needed")
  } finally { unlock() }
}

export async function rollback(cfg, cmd, sys) {
  const unlock = lock(cfg)
  try {
    const { from, active, before } = preflight(cfg, {}, sys)
    check(from === cmd.expected, "current release is not the expected one")
    const previous = marker(cfg, from)?.previous
    check(previous && SHA.test(previous) && marker(cfg, previous), "no previous deployed release")
    pointCurrent(cfg, previous)
    restart(active, sys)
    if (await waitHealthy(cfg, active, before, sys)) {
      history(cfg, { at: sys.now(), action: "rollback", from, to: previous, result: "ok" })
      return { result: "rolled-back", sha: previous, previous: from }
    }
    pointCurrent(cfg, from)
    restart(active, sys)
    const restored = await waitHealthy(cfg, active, before, sys)
    history(cfg, { at: sys.now(), action: "rollback", from, to: previous, result: restored ? "kept" : "unhealthy" })
    fail(restored ? "previous release unhealthy; kept " + from : "both releases unhealthy; owner action needed")
  } finally { unlock() }
}

export function status(cfg, sys) {
  let current = null
  try { current = currentRelease(cfg) } catch { /* reported as null */ }
  return { current, pins: cfg.pins, units: cfg.units.map((u) => ({ name: u.name, state: sys.isActive(u.name) })) }
}

/** Owner only, at the console: record an owner-installed releases/<sha> that `current` already points to. */
export function adopt(cfg, sha, sys) {
  check(SHA.test(sha), "sha")
  check(isLink(currentLink(cfg)) && readlinkSync(currentLink(cfg)) === "releases/" + sha, "current must already point to releases/<sha>")
  check(!marker(cfg, sha), "already adopted")
  checkUnits(cfg, sys)
  const dir = join(releasesDir(cfg), sha)
  writeFileSync(join(dir, MARKER), JSON.stringify({ sha, previous: null, at: new Date(sys.now()).toISOString(), pins: cfg.pins, adopted: true }), { mode: 0o640 })
  // The owner runs adopt as root; the marker belongs to whoever owns the release,
  // so the deploy account can still read it on its next deploy.
  const { uid, gid } = statSync(dir)
  chownSync(join(dir, MARKER), uid, gid)
  history(cfg, { at: sys.now(), action: "adopt", to: sha, result: "ok" })
  return { result: "adopted", sha }
}

/** Keep the newest `keep` marked releases plus the protected ones; never touch unmarked directories. */
function prune(cfg, protect) {
  const marked = readdirSync(releasesDir(cfg)).filter((d) => SHA.test(d) && marker(cfg, d))
    .map((d) => ({ d, t: statSync(join(releasesDir(cfg), d, MARKER)).mtimeMs })).sort((a, b) => b.t - a.t)
  for (const { d } of marked.slice(cfg.keep)) if (!protect.includes(d)) rmSync(join(releasesDir(cfg), d), { recursive: true })
}

// ---- real system ---------------------------------------------------------------------------

export const realSystem = {
  unitFile: (p) => readFileSync(p, "utf8"),
  isActive(name) {
    try { return execFileSync("/usr/bin/systemctl", ["is-active", name], { encoding: "utf8" }).trim() }
    catch (e) { return String(e.stdout ?? "").trim() || "unknown" }
  },
  // sudoers grants exactly these verbs on exactly the adopted units (README).
  systemctl: (verb, name) => execFileSync("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", verb, name], { stdio: "inherit" }),
  list(file) {
    return execFileSync("/usr/bin/tar", ["-tvf", file], { encoding: "utf8", maxBuffer: 64 << 20 }).split("\n").filter(Boolean).map((line) => {
      const name = line.split(/\s+/).slice(5).join(" ").replace(/\/$/, "")
      return { type: line[0] === "-" ? "file" : line[0] === "d" ? "dir" : "other", name }
    })
  },
  extract: (file, dir) => execFileSync("/usr/bin/tar", ["-xf", file, "-C", dir, "--no-same-owner", "--no-same-permissions"], { stdio: "inherit" }),
  run: (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit", env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: cwd } }),
  async fetchJson(url) {
    const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) })
    if (!r.ok) throw new Error("status " + r.status)
    return r.json()
  },
  readFile: (p) => readFileSync(p, "utf8"),
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
}

async function readStdin(max) {
  const chunks = []
  let n = 0
  for await (const c of process.stdin) {
    n += c.length
    check(n <= max, "archive size")
    chunks.push(c)
  }
  return Buffer.concat(chunks)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o027)
  const cfg = loadConfig()
  const remote = process.env.SSH_ORIGINAL_COMMAND
  const run = async () => {
    if (remote === undefined) {
      check(process.argv[2] === "adopt", "only adopt runs locally")
      return adopt(cfg, process.argv[3], realSystem)
    }
    const cmd = parseCommand(remote)
    if (cmd.verb === "status") return status(cfg, realSystem)
    if (cmd.verb === "rollback") return rollback(cfg, cmd, realSystem)
    if (cmd.verb === "check") return checkRelease(cfg, cmd, await readStdin(cfg.maxBytes), realSystem)
    return deploy(cfg, cmd, await readStdin(cfg.maxBytes), realSystem)
  }
  run().then((r) => console.log(JSON.stringify(r)), (e) => { console.error("refused: " + e.message); process.exitCode = 1 })
}
