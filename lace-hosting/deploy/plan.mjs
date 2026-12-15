// What the automatic deployment workflow may do for one run. Pure checks,
// no network: the workflow passes the main tip it read and the environment
// variables the owner approved. Printed as GitHub step outputs.
//
// Off unless SEALDRAW_DEPLOY=enabled, so the manual `SealDraw public sites`
// release keeps working exactly as before. Pins only come from the approved
// environment variables and must equal the pins configured on the host
// (checked there). A routine push never changes pins, never touches keys or
// funds and runs no on-chain action: it ships code and restarts what runs.
import { pinConfig } from "../../seal-draw-web/scripts/release-pins.mjs"
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const SURFACES = Object.freeze(["vps", "reviewer", "app"])
/** Files the VPS needs; nothing else from the checkout is shipped. */
export const VPS_PATHS = Object.freeze(["blueprint", "lace-hosting", "off-chain", "seal-draw-web/scripts/release-pins.mjs"])
const SHA = /^[0-9a-f]{40}$/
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

export function deployPlan(env) {
  const off = (reason) => ({ deploy: false, reason })
  if (env.SEALDRAW_DEPLOY !== "enabled") return off("automatic deployment is off (SEALDRAW_DEPLOY)")
  const event = env.GITHUB_EVENT_NAME
  if (env.GITHUB_REF !== "refs/heads/main") throw Error("only main deploys")
  if (!SHA.test(env.GITHUB_SHA ?? "") || env.MAIN_HEAD !== env.GITHUB_SHA) throw Error("main advanced since this run started")
  let action = "deploy"
  if (event === "workflow_dispatch") {
    action = env.INPUT_ACTION
    if (!["deploy", "rollback"].includes(action)) throw Error("action must be deploy or rollback")
    if (action === "deploy" && env.INPUT_RELEASE_SHA !== env.GITHUB_SHA) throw Error("release_sha must be the reviewed main tip")
    if (action === "rollback" && !SHA.test(env.INPUT_RELEASE_SHA ?? "")) throw Error("rollback needs the release it replaces")
  } else if (event !== "push") throw Error("event")
  const list = action === "rollback" ? ["vps"] : surfaces(env.SEALDRAW_DEPLOY_SURFACES)
  const pins = pinConfig({ current: env.SEALDRAW_PUBLIC_PIN, reviewedLegacy: env.SEALDRAW_PUBLIC_LEGACY_PINS, approvedLegacy: env.SEALDRAW_PUBLIC_LEGACY_PINS })
  if ((list.includes("vps") || list.includes("app")) && !pins.current) throw Error("SEALDRAW_PUBLIC_PIN required")
  const mode = env.SEALDRAW_SMOKE_MODE ?? "disabled"
  if (!["disabled", "open"].includes(mode)) throw Error("SEALDRAW_SMOKE_MODE must be disabled or open")
  const plan = { deploy: true, action, surfaces: list, sha: env.GITHUB_SHA, pin: pins.current, legacy: pins.legacy, smokeArgs: mode === "open" ? "--open" : "" }
  if (list.includes("vps")) {
    if (!HOST.test(env.SEALDRAW_VPS_HOST ?? "")) throw Error("SEALDRAW_VPS_HOST must be a DNS name")
    if (!USER.test(env.SEALDRAW_VPS_USER ?? "") || env.SEALDRAW_VPS_USER === "root") throw Error("SEALDRAW_VPS_USER must be a non-root account")
    knownHosts(env.SEALDRAW_VPS_KNOWN_HOSTS, env.SEALDRAW_VPS_HOST)
    if (action === "rollback") plan.expected = env.INPUT_RELEASE_SHA
  }
  return plan
}

/** The forced command line the host accepts (lace-hosting/deploy/host.mjs parseCommand). */
export function remoteCommand(plan, digest) {
  if (plan.action === "rollback") return "rollback " + plan.expected
  if (!/^[0-9a-f]{64}$/.test(digest ?? "")) throw Error("archive digest")
  return ["deploy", plan.sha, digest, plan.pin, plan.legacy.length ? plan.legacy.join(",") : "-"].join(" ")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  if (process.argv[2] === "known-hosts") process.stdout.write(knownHosts(env.SEALDRAW_VPS_KNOWN_HOSTS, env.SEALDRAW_VPS_HOST))
  else if (process.argv[2] === "command") process.stdout.write(remoteCommand(deployPlan(env), process.argv[3]))
  else if (process.argv[2] === "paths") process.stdout.write(VPS_PATHS.join("\n"))
  else {
    const p = deployPlan(env)
    const out = {
      deploy: String(p.deploy), reason: p.reason ?? "", action: p.action ?? "",
      vps: String(!!p.surfaces?.includes("vps")), reviewer: String(!!p.surfaces?.includes("reviewer")), app: String(!!p.surfaces?.includes("app")),
      pin: p.pin ?? "", legacy: (p.legacy ?? []).join(","), smoke_args: p.smokeArgs ?? "",
    }
    console.log(JSON.stringify(out))
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, Object.entries(out).map(([k, v]) => k + "=" + v).join("\n") + "\n")
  }
}
