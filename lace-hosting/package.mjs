// Run from the repo root after building steel-draw-web. The destination
// must be new. Only Vite's release assets and one bundled HTTP handler leave.
import { mkdirSync, copyFileSync, readdirSync, writeFileSync, realpathSync } from "node:fs"
import { isAbsolute, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)))
const web = join(root, "steel-draw-web")
const { build } = createRequire(join(web, "package.json"))("esbuild")
const out = process.argv[2]
const routed = process.argv[3] === "--routed"
const backend = process.argv[4]
if (routed && (!backend || !isAbsolute(backend) || resolve(backend).startsWith(root + sep)))
  throw Error("Pass a separate new VPS output folder outside the repository")
if (!out || !isAbsolute(out) || resolve(out).startsWith(root + sep)) throw Error("Pass a new absolute output folder outside the repository")
mkdirSync(out, { mode: 0o700 })
mkdirSync(join(out,"api"))
mkdirSync(join(out,"public"))
mkdirSync(join(out,"public","assets"))
const source = join(web,"dist")
copyFileSync(join(source,"index.html"),join(out,"public/index.html"))
for (const file of readdirSync(join(source,"assets"),{withFileTypes:true})) {
  if (!file.isFile() || !/^[A-Za-z0-9_.-]+\.(js|css|woff2)$/.test(file.name)) throw Error("Unexpected build asset")
  copyFileSync(join(source,"assets",file.name), join(out,"public/assets",file.name))
}
if (routed) {
  mkdirSync(backend, { mode:0o700 })
  await build({ bundle:true, platform:"node", target:"node22", format:"esm", external:["@meshsdk/*"],
    nodePaths:[join(web,"node_modules")], entryPoints:[join(root,"lace-hosting/private.mjs")],
    outfile:join(backend,"private.mjs") })
}
const api = routed ? "relay" : "connect"
await build({ bundle: true, platform: "node", target:"node22", format:"esm",
  nodePaths: [join(web,"node_modules")], entryPoints:[join(root,"lace-hosting",api+".mjs")],
  outfile: join(out,"api",api+".mjs"), minify:true })
writeFileSync(join(out,"package.json"),JSON.stringify({private:true,type:"module",engines:{node:"22.x"}}))
writeFileSync(join(out,"vercel.json"),JSON.stringify({
  framework:null, cleanUrls:true, outputDirectory:"public",
  rewrites:routed ? [{source:"/api/v1/:path*",destination:"/api/relay?__route=:path*"}] : ["/api/v1/context","/api/v1/wallet/check"].map(source=>({source,destination:"/api/connect"})),
  headers:[{source:"/(.*)",headers:[
    {key:"Content-Security-Policy",value:"default-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; form-action 'none'"},
    {key:"X-Content-Type-Options",value:"nosniff"},{key:"Referrer-Policy",value:"no-referrer"},
    {key:"X-Robots-Tag",value:"noindex, nofollow"},
  ]}],
},null,2))
