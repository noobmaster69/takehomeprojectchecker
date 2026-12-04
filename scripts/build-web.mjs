// Bundles the checker into ONE self-contained HTML file: dist/takehome-check.html
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";

import { RULES, TREE_RULES } from "../src/rules/index.ts";

const common = { bundle: true, write: false, format: "iife", target: "es2022", legalComments: "none" };
const { version } = JSON.parse(await readFile("package.json", "utf8"));

// 1. The worker becomes a string...
const worker = await build({ ...common, entryPoints: ["web/worker.ts"] });
// 2. ...that is compiled into the page script as the WORKER_SOURCE constant.
const main = await build({
  ...common,
  entryPoints: ["web/main.ts"],
  define: {
    WORKER_SOURCE: JSON.stringify(worker.outputFiles[0].text),
    APP_VERSION: JSON.stringify(version),
    CHECK_COUNT: String(RULES.length + TREE_RULES.length),
  },
});

// An inline script must never contain a literal closing script tag.
const script = main.outputFiles[0].text.replaceAll("</script", "<\\/script");

// 3. Lock the page down. Only this exact script may run, workers only from blobs,
//    and connect-src 'none' means the page cannot send anything anywhere.
const hash = createHash("sha256").update(script).digest("base64");
const csp = [
  "default-src 'none'",
  `script-src 'sha256-${hash}'`,
  "worker-src blob:",
  "style-src 'unsafe-inline'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

const template = await readFile("web/index.html", "utf8");
const html = template.replace("__CSP__", () => csp).replace("__MAIN__", () => script);
await mkdir("dist", { recursive: true });
await writeFile("dist/takehome-check.html", html);
console.log(`dist/takehome-check.html  ${(html.length / 1024).toFixed(1)} kB  sha256 ${createHash("sha256").update(html).digest("hex")}`);
