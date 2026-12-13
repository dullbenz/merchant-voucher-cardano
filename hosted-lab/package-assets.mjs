// Package from the same checkout so the hosted UI continues to exercise the
// real local console. Fail rather than silently shipping a changed app seam.
import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
const out = new URL("./public/", import.meta.url);
const upstream = new URL("../off-chain/web/", import.meta.url);
await mkdir(out, { recursive: true });
const swap = (text, fragment, replacement) => {
  if (text.split(fragment).length !== 2) throw new Error("Unexpected devnet UI source seam: " + fragment);
  return text.replace(fragment, replacement);
};
let html = await readFile(new URL("index.html", upstream), "utf8");
html = swap(html, /<title>[^<]+<\/title>/i, "<title>Steel Draw Interactive Lab · test ADA</title>");
html = swap(html, /<h1>[^<]+<\/h1>/i, "<h1>Steel Draw Interactive Lab</h1>");
html = swap(html, '<script src="/app.js" defer></script>', '<script src="/demo-gate.js" defer></script><script src="/app.js" defer></script>');
html = swap(html, "<main>", `<section class="panel" id="demo-access">
  <h2>Open the test lab</h2>
  <p>Use your demo access code. Every action uses faucet test ADA on an isolated Cardano devnet, not the public Preprod chain. Do not connect or enter a real wallet.</p>
  <p><a href="https://lotbill-preprod-review.vercel.app/">See the recorded Preprod demonstration</a></p>
  <form id="demo-login" class="row"><label>Demo access code <input type="password" name="code" maxlength="128" required /></label><button>Open lab</button></form>
  <p id="demo-status" role="status"></p>
</section><main hidden>`);
let js = await readFile(new URL("app.js", upstream), "utf8");
js = swap(js, 'const res = await fetch(path,', 'const res = await fetch("/api/demo?route=" + encodeURIComponent(path),');
js = swap(js, 'document.addEventListener("DOMContentLoaded",', 'document.addEventListener("sealdraw-demo-open",');
await Promise.all([
  writeFile(new URL("index.html", out), html),
  writeFile(new URL("app.js", out), js),
  readFile(new URL("style.css", upstream), "utf8").then(css => writeFile(new URL("style.css", out), css + "\nmain[hidden], #demo-access[hidden] { display: none !important; }\n")),
  copyFile(new URL("demo-gate.js", import.meta.url), new URL("demo-gate.js", out))
]);
