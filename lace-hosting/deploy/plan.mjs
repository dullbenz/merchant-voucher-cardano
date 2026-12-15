// What the automatic deployment workflow may do for one run. Pure checks,
// no network: the workflow passes the main tip it read and the environment
// variables the owner approved. Printed as GitHub step outputs.
//
// Off unless SEALDRAW_DEPLOY=enabled, so the manual `SealDraw public sites`
// release keeps working exactly as before. Variable sources, one per value:
//   repository variables   SEALDRAW_DEPLOY, _MODE, _SURFACES, SEALDRAW_SMOKE_MODE (every job)
//   sealdraw-deploy-plan   SEALDRAW_PUBLIC_PIN, SEALDRAW_PUBLIC_LEGACY_PINS (plan job only)
//   plan job outputs       action, sha, pin, legacy, expected (vps, reviewer, app jobs)
//   sealdraw-vps           SEALDRAW_VPS_HOST, _USER, _KNOWN_HOSTS, secret SEALDRAW_VPS_DEPLOY_KEY
//   sealdraw-app           its own SEALDRAW_PUBLIC_PIN/_LEGACY_PINS, which must equal the plan's
// Pins must also equal the pins configured on the host (checked there). A routine push never changes pins, never touches keys or
// funds and runs no on-chain action: it ships code and restarts what runs.
import { pinConfig } from "../../seal-draw-web/scripts/release-pins.mjs"
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const SURFACES = Object.freeze(["vps", "reviewer", "app"])
/** Files the VPS needs; nothing else from the checkout is shipped. */
export const VPS_PATHS = Object.freeze(["blueprint", "lace-hosting", "off-chain", "seal-draw-web/scripts/release-pins.mjs"])
const SHA = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const USER = /^[a-z_][a-z0-9_-]{0,31}$/
const KEY_TYPES = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521"]

/** Pinned host keys: `host type base64` lines for exactly this host; no wildcards, hashes or markers. */
export function knownHosts(text, host) {
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean)
  if (!lines.length) throw Error("pinned host key required (no trust on first use)")
  for (const l of lines) {
    const [h, type, key, ...rest] = l.split(/\s+/)
    if (rest.length || h !== host || !KEY_TYPES.includes(type) || !/^[A-Za-z0-9+/]+={0,2}$/.test(key ?? "") || key.length < 60)
      throw Error("host key line must be `" + host + " <ed25519|ecdsa type> <key>`")
  }
  return lines.join("\n") + "\n"
}

export function surfaces(value) {
  const list = String(value ?? "").split(",").map((s) => s.trim()).filter(Boolean)
  if (!list.length) throw Error("SEALDRAW_DEPLOY_SURFACES is empty")
  for (const s of list) if (!SURFACES.includes(s)) throw Error("unknown surface " + s)
  if (new Set(list).size !== list.length) throw Error("repeated surface")
  // Fixed order: the service first, so the app is only published against a verified service.
  return SURFACES.filter((s) => list.includes(s))
}

/**
 * Staged adoption (README, "Staged adoption"). Unset means dry-run.
 *   dry-run  every run only sends `check` to the host: nothing is extracted,
 *            switched or restarted, and the reviewer and app jobs are skipped
 *   manual   a push still only checks; a reviewed workflow_dispatch may deploy
 *            or roll back (used to rehearse deploy and rollback once)
 *   live     a push to main deploys; dispatch may deploy or roll back
 */
export const MODES = Object.freeze(["dry-run", "manual", "live"])
export function deployMode(value) {
  const m = String(value ?? "").trim() || "dry-run"
  if (!MODES.includes(m)) throw Error("SEALDRAW_DEPLOY_MODE must be dry-run, manual or live")
  return m
}

export function deployPlan(env) {
  const off = (reason) => ({ deploy: false, reason })
  if (env.SEALDRAW_DEPLOY !== "enabled") return off("automatic deployment is off (SEALDRAW_DEPLOY)")
  const mode = deployMode(env.SEALDRAW_DEPLOY_MODE)
  const event = env.GITHUB_EVENT_NAME
  if (env.GITHUB_REF !== "refs/heads/main") throw Error("only main deploys")
  if (!SHA.test(env.GITHUB_SHA ?? "") || env.MAIN_HEAD !== env.GITHUB_SHA) throw Error("main advanced since this run started")
  let action = "deploy"
  if (event === "workflow_dispatch") {
    action = env.INPUT_ACTION
    if (!["deploy", "rollback", "check"].includes(action)) throw Error("action must be deploy, rollback or check")
    if (action !== "rollback" && env.INPUT_RELEASE_SHA !== env.GITHUB_SHA) throw Error("release_sha must be the reviewed main tip")
    if (action === "rollback" && !SHA.test(env.INPUT_RELEASE_SHA ?? "")) throw Error("rollback needs the release it replaces")
    if (mode === "dry-run" && action === "rollback") throw Error("rollback needs SEALDRAW_DEPLOY_MODE manual or live")
    if (mode === "dry-run") action = "check"
  } else if (event === "push") {
    if (mode !== "live") action = "check"
  } else throw Error("event")
  // A check touches only the host, and only to read; the public sites wait for a real deploy.
  const list = action === "rollback" || action === "check" ? ["vps"] : surfaces(env.SEALDRAW_DEPLOY_SURFACES)
  const pins = pinConfig({ current: env.SEALDRAW_PUBLIC_PIN, reviewedLegacy: env.SEALDRAW_PUBLIC_LEGACY_PINS, approvedLegacy: env.SEALDRAW_PUBLIC_LEGACY_PINS })
  if ((list.includes("vps") || list.includes("app")) && !pins.current) throw Error("SEALDRAW_PUBLIC_PIN required")
  // The public smoke's required write mode, unrelated to the deploy stage above.
  // An unset repository variable reaches the job as "", which means the default.
  const smokeMode = String(env.SEALDRAW_SMOKE_MODE ?? "").trim() || "disabled"
  if (!["disabled", "open"].includes(smokeMode)) throw Error("SEALDRAW_SMOKE_MODE must be disabled or open")
  const plan = { deploy: true, mode, smokeMode, action, surfaces: list, sha: env.GITHUB_SHA, pin: pins.current, legacy: pins.legacy, smokeArgs: smokeMode === "open" ? "--open" : "" }
  if (action === "rollback") plan.expected = env.INPUT_RELEASE_SHA
  // Connection settings (host, user, host key) live only in `sealdraw-vps` and are
  // checked by the vps job (vpsStep); this job holds only the pins.
  return plan
}

/** Step outputs of the plan job: the only source of pins and action for later jobs. */
export function planOutputs(p) {
  return {
    deploy: String(p.deploy), reason: p.reason ?? "", mode: p.mode ?? "", action: p.action ?? "",
    vps: String(!!p.surfaces?.includes("vps")), reviewer: String(!!p.surfaces?.includes("reviewer")), app: String(!!p.surfaces?.includes("app")),
    sha: p.sha ?? "", pin: p.pin ?? "", legacy: (p.legacy ?? []).join(","), expected: p.expected ?? "", smoke_args: p.smokeArgs ?? "",
  }
}

/**
 * The vps job. It takes the action, commit and pins only from the plan job's declared
 * outputs (PLAN_*). It takes the connection settings only from its own
 * `sealdraw-vps` environment. It re-validates both and requires main not to have
 * moved. The host then checks the pins against its own configuration.
 */
export function vpsStep(env) {
  const action = env.PLAN_ACTION
  if (!["check", "deploy", "rollback"].includes(action)) throw Error("plan action")
  if (!SHA.test(env.PLAN_SHA ?? "") || env.PLAN_SHA !== env.GITHUB_SHA || env.MAIN_HEAD !== env.GITHUB_SHA) throw Error("main advanced since the plan")
  if (!HEX64.test(env.PLAN_PIN ?? "")) throw Error("plan pin")
  const legacy = env.PLAN_LEGACY ? env.PLAN_LEGACY.split(",") : []
  if (!legacy.every((p) => HEX64.test(p)) || new Set(legacy).size !== legacy.length || legacy.includes(env.PLAN_PIN)) throw Error("plan legacy pins")
  if (action === "rollback" ? !SHA.test(env.PLAN_EXPECTED ?? "") : env.PLAN_EXPECTED) throw Error("plan rollback target")
  if (!HOST.test(env.SEALDRAW_VPS_HOST ?? "")) throw Error("SEALDRAW_VPS_HOST must be a DNS name")
  if (!USER.test(env.SEALDRAW_VPS_USER ?? "") || env.SEALDRAW_VPS_USER === "root") throw Error("SEALDRAW_VPS_USER must be a non-root account")
  knownHosts(env.SEALDRAW_VPS_KNOWN_HOSTS, env.SEALDRAW_VPS_HOST)
  return { action, sha: env.PLAN_SHA, pin: env.PLAN_PIN, legacy, expected: action === "rollback" ? env.PLAN_EXPECTED : undefined }
}

/** The forced command line the host accepts (lace-hosting/deploy/host.mjs parseCommand). */
export function remoteCommand(plan, digest) {
  if (plan.action === "rollback") return "rollback " + plan.expected
  if (!HEX64.test(digest ?? "")) throw Error("archive digest")
  if (!["deploy", "check"].includes(plan.action)) throw Error("action")
  return [plan.action, plan.sha, digest, plan.pin, plan.legacy.length ? plan.legacy.join(",") : "-"].join(" ")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  if (process.argv[2] === "known-hosts") process.stdout.write(knownHosts(env.SEALDRAW_VPS_KNOWN_HOSTS, env.SEALDRAW_VPS_HOST))
  else if (process.argv[2] === "vps-action") process.stdout.write(vpsStep(env).action)
  else if (process.argv[2] === "command") process.stdout.write(remoteCommand(vpsStep(env), process.argv[3]))
  else if (process.argv[2] === "paths") process.stdout.write(VPS_PATHS.join("\n"))
  else {
    const out = planOutputs(deployPlan(env))
    console.log(JSON.stringify(out))
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, Object.entries(out).map(([k, v]) => k + "=" + v).join("\n") + "\n")
  }
}
