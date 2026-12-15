// Release pins for the participant app (spec/sealdraw-v3.md). Pure checks,
// no network, no dependencies:
// used by .github/scripts/public-site.sh before the build, against the built
// bundle before upload, and by lace-hosting/verify-release.mjs after deploy.
//
//   node seal-draw-web/scripts/release-pins.mjs config      # validates env, prints the legacy list
//   node seal-draw-web/scripts/release-pins.mjs dist <dir>  # the bundle embeds every pin
//
// Env: VITE_SEALDRAW_MANIFEST_SHA256 (current), REVIEWED_LEGACY_PINS (dispatch
// input), SEALDRAW_PUBLIC_LEGACY_PINS (approved environment variable).
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { pathToFileURL } from "node:url"

const HASH = /^[0-9a-f]{64}$/
/** Wallet exits that must stay available for every older release (service EXIT_ACTIONS). */
export const EXIT_ACTIONS = Object.freeze(["cancel", "claim", "refund", "close", "reclaim", "burnLosing"])

/**
 * Releases whose participants must never lose their exits from this URL.
 * Reviewed in Git: any app build whose current pin is not one of these must
 * keep every one of them as a legacy pin. V3 is the first release this app
 * serves, so there are none; the legacy mechanism stays for a later upgrade.
 */
export const RETAINED_PINS = Object.freeze([])

/** Strict comma list: every entry a lowercase 64-hex digest, no blanks, no repeats. */
export function pinList(value, what = "legacy pins") {
  const s = String(value ?? "").trim()
  if (s === "") return []
  const list = s.split(",").map((x) => x.trim())
  for (const p of list) if (!HASH.test(p)) throw Error(what + ": every entry must be a 64-hex digest")
  if (new Set(list).size !== list.length) throw Error(what + ": repeated digest")
  return list
}

/**
 * Pins for one app build. The reviewed input must equal the approved
 * environment variable exactly (same set), no legacy pin may equal the
 * current one, and every retained release must stay pinned unless it is the
 * current release. A build without a current pin (push test builds) carries
 * no legacy pins either.
 */
export function pinConfig({ current, reviewedLegacy, approvedLegacy, retained = RETAINED_PINS }) {
  const cur = String(current ?? "")
  const reviewed = pinList(reviewedLegacy, "reviewed legacy pins")
  const approved = pinList(approvedLegacy, "approved legacy pins")
  if (cur === "") {
    if (reviewed.length || approved.length) throw Error("legacy pins need a current pin")
    return { current: "", legacy: [] }
  }
  if (!HASH.test(cur)) throw Error("current pin must be a 64-hex digest")
  const same = reviewed.length === approved.length && reviewed.every((p) => approved.includes(p))
  if (!same) throw Error("reviewed legacy pins must equal the approved SEALDRAW_PUBLIC_LEGACY_PINS")
  if (reviewed.includes(cur)) throw Error("a legacy pin cannot be the current pin")
  for (const p of retained) if (p !== cur && !reviewed.includes(p)) throw Error("retained release " + p.slice(0, 16) + " must stay a legacy pin")
  return { current: cur, legacy: reviewed }
}

/** Pre-upload: the built JavaScript embeds the current pin and every legacy pin. */
export function checkDist(dir, { current, legacy }) {
  const assets = join(dir, "assets")
  const js = readdirSync(assets).filter((f) => f.endsWith(".js")).map((f) => readFileSync(join(assets, f), "utf8")).join("\n")
  for (const p of [current, ...legacy].filter(Boolean)) if (!js.includes(p)) throw Error("bundle does not embed pin " + p.slice(0, 16))
  return true
}

const sorted = (v) =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v
/**
 * The public-manifest digest a deployment entry pins to: the V3 Manifest
 * fields (service manifest.ts, review.ts manifestDigest), key-sorted.
 */
export function deploymentDigest(d) {
  const { id, network, policy, scriptHex, factoryHex, factoryUnit, verifierHash, scriptRefs, preset } = d
  return createHash("sha256")
    .update(JSON.stringify(sorted({ id, network, policy, scriptHex, factoryHex, factoryUnit, verifierHash, scriptRefs, preset })))
    .digest("hex")
}

/**
 * Post-deploy (and pre-cutover against the service): every legacy pin is
 * served as an older release, exactly once, matching its digest, never
 * offering create, in a defined phase, with every wallet exit available.
 */
export function verifyLegacy(context, legacy) {
  if (!legacy.length) return true
  const served = context?.legacyDeployments ?? []
  if (!Array.isArray(served)) throw Error("legacyDeployments is not a list")
  for (const pin of legacy) {
    const found = served.filter((d) => d?.manifestDigest === pin)
    if (found.length !== 1) throw Error("older release " + pin.slice(0, 16) + " is not served")
    const d = found[0]
    if (deploymentDigest(d) !== pin) throw Error("older release " + pin.slice(0, 16) + " does not match its pin")
    if (d.id === context.deploymentId) throw Error("older release is served as current")
    if (!["drain", "recovery"].includes(d.phase)) throw Error("older release has no drain or recovery phase")
    const caps = Array.isArray(d.capabilities) ? d.capabilities : []
    if (caps.includes("create")) throw Error("older release offers create")
    if (d.phase === "recovery" && caps.includes("order")) throw Error("older release in recovery offers order")
    for (const a of EXIT_ACTIONS) if (!caps.includes(a)) throw Error("older release lost exit " + a)
  }
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const config = pinConfig({ current: env.VITE_SEALDRAW_MANIFEST_SHA256, reviewedLegacy: env.REVIEWED_LEGACY_PINS, approvedLegacy: env.SEALDRAW_PUBLIC_LEGACY_PINS })
  if (process.argv[2] === "config") process.stdout.write(config.legacy.join(","))
  else if (process.argv[2] === "dist") checkDist(process.argv[3], config)
  else throw Error("usage: release-pins.mjs config | dist <dir>")
}
