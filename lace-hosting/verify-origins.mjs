// Explicit, read-only check against the single production origin. Launches
// ephemeral Chromium, never a user's profile. The connector is synthetic,
// the HTTPS application, session checks and the pinned Preprod reads are real.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { randomBytes } from "node:crypto"
import { verifyRelease } from "./verify-release.mjs"
import { origin } from "./routes.mjs"

const { chromium } = createRequire(new URL("../seal-draw-web/package.json",import.meta.url))("playwright")
const reviewer = "https://seal-draw-preprod-review.vercel.app/"
const pin = process.env.SEALDRAW_EXPECT_PIN
assert(/^[a-f0-9]{64}$/.test(pin), "set SEALDRAW_EXPECT_PIN to the reviewed public manifest digest")
const policies = ["default-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "form-action 'none'"]
async function verifyHttp(site, other) {
  const get = (path,init) => fetch(site+path,{...init,redirect:"error",signal:AbortSignal.timeout(25000)})
  const home = await get("/")
  assert.equal(home.status,200)
  const html = await home.text()
  assert(html.includes("<title>SealDraw · Cardano Preprod</title>"))
  assert(html.includes('property="og:title" content="SealDraw · Cardano Preprod"'))
  const csp = home.headers.get("content-security-policy")?.split(";").map(v=>v.trim())
  assert(policies.every(p => csp?.includes(p)))
  const denied = async (method,path,headers) => {
    const r = await get(path,{method,headers})
    assert([403,405].includes(r.status),method+" "+path+" returned "+r.status)
    assert(!r.headers.has("access-control-allow-origin") && !r.headers.has("access-control-allow-credentials"))
  }
  for (const foreign of [other,new URL(reviewer).origin]) {
    await denied("OPTIONS","/api/v1/wallet/check",{
      origin:foreign,"access-control-request-method":"POST",
      "access-control-request-headers":"content-type,x-csrf-token",
    })
    await denied("GET","/api/v1/context",{origin:foreign})
    await denied("POST","/api/v1/wallet/check",{origin:foreign,"content-type":"application/json"})
  }
  const response = await get("/api/v1/context")
  assert.equal(response.status,200)
  const cookie = response.headers.get("set-cookie") ?? ""
  assert(/^__Host-sd_session=/.test(cookie) && !/domain=/i.test(cookie))
  for (const attr of [/;\s*HttpOnly/i,/;\s*Secure/i,/;\s*Path=\//i,/;\s*SameSite=Strict/i]) assert(attr.test(cookie))
  const c = await response.json()
  verifyRelease(c, pin)
  assert(!response.headers.has("access-control-allow-origin"))
  console.log(site,"SealDraw metadata, restricted CSP, CORS, preflight, host cookie, pinned pilot",c.service.writeMode)
}

const browser = await chromium.launch()
try {
  const context = await browser.newContext()
  {
    const site=origin, other="https://retired.example.invalid"
    await verifyHttp(site,other)
    const page = await context.newPage()
    const addr = "60"+randomBytes(28).toString("hex")
    const paths = []
    const errors = []
    page.setDefaultTimeout(25000)
    page.on("pageerror",()=>errors.push("page error"))
    page.on("request", r => {
      const url = new URL(r.url())
      if (url.origin !== site) errors.push("unexpected origin")
      if (r.method() !== "GET") paths.push([r.method(),url.pathname])
    })
    await page.addInitScript(address => {
      window.testWallet = { calls:0, signs:0, mode:sessionStorage.getItem("test-permission") || "deny" }
      const state = window.testWallet
      window.cardano = { lace:{
        supportedExtensions:[{cip:142}],
        async isEnabled() { return state.calls > 0 && state.mode === "preprod" },
        async enable(options) {
          state.calls++
          if (options?.extensions?.[0]?.cip !== 142) throw Error("missing CIP-142")
          if (state.mode === "deny") throw {code:-3}
          if (state.mode === "preprod") sessionStorage.setItem("test-permission","preprod")
          return {
            getNetworkId:async()=>0,
            cip142:{getNetworkMagic:async()=>state.mode === "preview" ? 2 : 1},
            getChangeAddress:async()=>address, getUtxos:async()=>[],
            signTx:async()=>{ state.signs++; throw Error("unexpected signing") },
          }
        },
      }}
    },addr)
    const initial = page.waitForResponse(r=>r.url()===site+"/api/v1/context")
    await page.goto(site+"/#/wallet")
    assert.equal((await initial).status(),200)
    await page.getByRole("heading",{name:"Wallet setup"}).waitFor()
    await page.getByRole("link",{name:"SealDraw home"}).waitFor()
    await page.waitForFunction(()=>document.title.endsWith(" · SealDraw"))
    assert.equal(await page.locator("footer a[href='"+reviewer+"']").count(),1)
    assert.equal(await page.evaluate(()=>window.testWallet.calls),0)
    const setup = page.locator(".wallet-setup")
    await setup.getByRole("button",{name:"Connect Lace"}).click()
    await setup.getByText(/declined in Lace/).waitFor()
    await page.evaluate(()=>{window.testWallet.mode="preview"})
    await setup.getByRole("button",{name:"Check again"}).click()
    await setup.getByText(/Open Lace →/).waitFor()
    assert.equal(paths.length,0)
    await page.evaluate(()=>{window.testWallet.mode="preprod"})
    await setup.getByRole("button",{name:"Check again"}).click()
    await setup.getByText(/No test ADA is visible yet/).waitFor()
    assert.doesNotMatch(await setup.innerText(),/collateral/i)
    assert.deepEqual(await page.evaluate(()=>[window.testWallet.calls,window.testWallet.signs]),[3,0])
    await page.reload()
    await setup.getByText(/No test ADA is visible yet/).waitFor()
    for (const width of [390,1280]) {
      await page.setViewportSize({width,height:850})
      assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth))
    }
    assert.deepEqual(await page.evaluate(()=>[window.testWallet.calls,window.testWallet.signs]),[1,0])
    await setup.getByRole("button",{name:"Disconnect"}).click()
    await page.reload()
    await setup.getByRole("button",{name:"Connect Lace"}).waitFor()
    assert.equal(await page.evaluate(()=>window.testWallet.calls),0)
    assert(paths.length && paths.every(([method,path])=>method==="POST" && path==="/api/v1/wallet/check"))
    assert.deepEqual(errors,[])
    await page.getByRole("link",{name:"Draws",exact:true}).first().click()
    await page.getByRole("heading",{name:"Draws",exact:true}).waitFor()
    const create = page.getByRole("link",{name:"Create draw",exact:true})
    if (process.argv.includes("--open")) {
      await create.click()
      await page.getByRole("heading",{name:"Create a draw",exact:true}).waitFor()
      await page.locator(".metrics").getByText(/Seal window/).first().waitFor()
      assert.equal(await page.getByRole("button",{name:"Sign in Lace"}).count(),0)
    } else assert.equal(await create.count(),0)
    assert.equal(await page.evaluate(()=>window.testWallet.signs),0)
    assert.deepEqual(errors,[])
    await page.close()
    console.log(site,"mobile/desktop, synthetic Lace requires explicit consent, decline, wrong magic, empty Preprod account, no signing")
  }
} finally { await browser.close() }
