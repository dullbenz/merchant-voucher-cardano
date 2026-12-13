import { readFile } from "node:fs/promises";
const files = ["index.html", "style.css", "app.js", "demo-gate.js"];
const data = await Promise.all(files.map(f => readFile(new URL("./public/" + f, import.meta.url), "utf8")));
if (!data[0].includes("Steel Draw Interactive Lab") || !data[2].includes('/api/demo?route=')) {
  throw new Error("Hosted assets missing. Run the package script from the repository checkout.");
}
