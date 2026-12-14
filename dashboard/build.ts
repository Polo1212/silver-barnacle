// Build: bundle src/main.tsx -> dist/main.js and emit dist/index.html
// with src/styles.css inlined (no external assets / CDN).
// The backend serves dashboard/dist/ statically at / and /static,
// so index.html references ./main.js relatively (works under both mounts).
import { mkdir, readFile, writeFile } from "node:fs/promises";

const result = await Bun.build({
  entrypoints: ["src/main.tsx"],
  outdir: "dist",
  target: "browser",
  format: "esm",
  minify: true,
  sourcemap: "none",
  naming: "main.js",
  define: { "process.env.NODE_ENV": '"production"' },
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

await mkdir("dist", { recursive: true });
const [template, css] = await Promise.all([
  readFile("index.html", "utf8"),
  readFile("src/styles.css", "utf8"),
]);
if (!template.includes("<!-- STYLES -->")) {
  console.error("index.html is missing the <!-- STYLES --> placeholder");
  process.exit(1);
}
const html = template.replace("<!-- STYLES -->", `<style>\n${css}\n</style>`);
await writeFile("dist/index.html", html);
console.log("Built dist/index.html (CSS inlined) and dist/main.js");
