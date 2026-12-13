import { copyFile, mkdir } from "node:fs/promises";
const pub = new URL("../public/", import.meta.url);
await mkdir(pub, { recursive: true });
await Promise.all([["review.html", "index.html"], ["review.js", "review.js"], ["style.css", "style.css"]]
  .map(([src, dest]) => copyFile(new URL("../web/" + src, import.meta.url), new URL(dest, pub))));
