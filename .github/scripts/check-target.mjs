// Only the reviewed main tip may update an existing canonical project.
// Read names only. Production route and provider values stay on Vercel.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { originOf, DEFAULT_ORIGIN } from "../../lace-hosting/routes.mjs"
const env = process.env
assert(env.SURFACE === "app")
// Manual dispatch, or a validated push to main in the opt-in automatic workflow.
const auto = env.SEALDRAW_DEPLOY_AUTO === "1" && env.GITHUB_EVENT_NAME === "push"
assert(env.GITHUB_REF === "refs/heads/main" && (env.GITHUB_EVENT_NAME === "workflow_dispatch" || auto))
assert(/^[0-9a-f]{40}$/.test(env.REVIEWED_SHA) && env.REVIEWED_SHA === env.GITHUB_SHA)
const head = execFileSync("gh", ["api", "repos/dullbenz/merchant-voucher-cardano/branches/main", "--jq", ".commit.sha"], { encoding: "utf8" }).trim()
assert(head === env.GITHUB_SHA, "main advanced since review")
// The product origin (repository variable SEALDRAW_ORIGIN, default the public app).
const origin = originOf(env.SEALDRAW_ORIGIN)
const domain = new URL(origin).host
const { VERCEL_PROJECT_ID: project, VERCEL_ORG_ID: team, VERCEL_TOKEN: token } = env
assert(token && /^prj_[a-zA-Z0-9]+$/.test(project) && /^team_[a-zA-Z0-9]+$/.test(team), "Missing Vercel configuration")
async function get(path) {
  const r = await fetch("https://api.vercel.com/" + path + "?teamId=" + team, {
    headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(15000)
  })
  assert(r.ok, "Vercel project check failed")
  return r.json()
}
const alias = await get("v4/aliases/" + domain)
assert(alias.projectId === project && alias.alias === domain && !alias.redirect, "Incorrect site")
const {domains} = await get("v9/projects/" + project + "/domains")
assert(domains.length === 1 && domains[0].verified && domains[0].name === domain, "Unexpected or unverified domain")
const {envs} = await get("v10/projects/" + project + "/env")
const keys = new Set(envs.filter(e => e.target?.includes("production")).map(e => e.key))
// The relay reads SEALDRAW_ORIGIN at runtime; another origin than the default must be set there too.
for (const key of ["SEALDRAW_ROUTE_SECRET", "SEALDRAW_RELAY_HOST", ...(origin === DEFAULT_ORIGIN ? [] : ["SEALDRAW_ORIGIN"])])
  assert(keys.has(key), "Missing required production setting " + key)
const current = alias.deploymentId ?? alias.deployment?.id
assert(/^dpl_[a-zA-Z0-9]+$/.test(current))
console.log(domain, "current deployment", current)
// The deployment to restore if the published result fails its checks.
if (process.argv[2] !== "published" && env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, "previous=" + current + "\n")
if (process.argv[2] === "published") {
  const d = await get("v13/deployments/" + current)
  assert(d.projectId === project && d.target === "production" && d.readyState === "READY")
  assert(d.meta?.releaseSha === env.REVIEWED_SHA, "Published deployment did not match the reviewed SHA")
}
