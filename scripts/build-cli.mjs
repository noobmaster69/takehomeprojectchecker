// Bundles the command-line tool into one plain JavaScript file, so people who
// install it do not need a Node.js version that runs TypeScript directly.
import { createHash } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import { build } from "esbuild";

await build({
  entryPoints: ["src/cli.ts"],
  outfile: "dist/takehome-check.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  // Prefer each dependency's ES module build; jsonc-parser's default entry is a
  // UMD wrapper that cannot be bundled.
  mainFields: ["module", "main"],
  legalComments: "none",
  banner: { js: "#!/usr/bin/env node" },
});
await chmod("dist/takehome-check.cjs", 0o755);
const out = await readFile("dist/takehome-check.cjs");
console.log(`dist/takehome-check.cjs  ${(out.length / 1024).toFixed(1)} kB  sha256 ${createHash("sha256").update(out).digest("hex")}`);
