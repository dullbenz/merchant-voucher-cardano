// Run from the repo root after building seal-draw-web. The destination
// must be new. Only Vite's release assets and one bundled HTTP handler leave:
// the relay, which forwards the signed API routes to the VPS service.
//
//   node lace-hosting/package.mjs <new absolute folder outside the repo>
import { mkdirSync, copyFileSync, readdirSync, writeFileSync, realpathSync } from "node:fs"
import { isAbsolute, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)))
const web = join(root, "seal-draw-web")
const { build } = createRequire(join(web, "package.json"))("esbuild")
const out = process.argv[2]
if (process.argv.length !== 3) throw Error("Usage: package.mjs <new absolute output folder>")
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
await build({ bundle: true, platform: "node", target:"node22", format:"esm",
  nodePaths: [join(web,"node_modules")], entryPoints:[join(root,"lace-hosting","relay.mjs")],
  outfile: join(out,"api","relay.mjs"), minify:true })
writeFileSync(join(out,"package.json"),JSON.stringify({private:true,type:"module",engines:{node:"22.x"}}))
writeFileSync(join(out,"vercel.json"),JSON.stringify({
  framework:null, cleanUrls:true, outputDirectory:"public",
  rewrites:[{source:"/api/v1/:path*",destination:"/api/relay?__route=:path*"}],
  headers:[{source:"/(.*)",headers:[
    {key:"Content-Security-Policy",value:"default-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; form-action 'none'"},
    {key:"X-Content-Type-Options",value:"nosniff"},{key:"Referrer-Policy",value:"no-referrer"},
    {key:"X-Robots-Tag",value:"noindex, nofollow"},
  ]},
  // Vite names every asset by its content hash, so a name never changes meaning.
  {source:"/assets/(.*)",headers:[{key:"Cache-Control",value:"public, max-age=31536000, immutable"}]}],
},null,2))
