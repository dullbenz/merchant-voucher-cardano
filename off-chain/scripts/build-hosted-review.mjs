import { copyFile, mkdir, readdir } from "node:fs/promises";

const pub = new URL("../public/", import.meta.url);
const assets = ["review.js", "review.css", "review-inter.woff2", "review-barlow.woff2", "review-fonts.txt"];
await mkdir(pub, { recursive: true });
const allowed = new Set(["index.html", ...assets]);
if ((await readdir(pub)).some((name) => !allowed.has(name))) {
  throw Error("Unexpected hosted assets. Use a clean reviewer build directory.");
}
await Promise.all(
  [...allowed].map((name) => {
    const source = name === "index.html" ? "review.html" : name;
    return copyFile(new URL("../web/" + source, import.meta.url), new URL(name, pub));
  }),
);
