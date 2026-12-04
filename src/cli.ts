import { readFile, stat } from "node:fs/promises";
import { scan } from "./core/engine.ts";
import { SEVERITIES } from "./core/types.ts";
import type { Severity, Tree } from "./core/types.ts";
import { dirTree } from "./inputs/dir.ts";
import { zipTree } from "./inputs/zip.ts";
import { renderText } from "./report/text.ts";
import { RULES, TREE_RULES } from "./rules/index.ts";

const USAGE = `Usage: takehome-check <folder | file.zip> [--json] [--fail-on <severity>] [--no-color]

Lists everything in a project that would run by itself, and when.
Reads files only. Never runs git, a package manager or anything from the project.

Exit codes: 0 nothing at or above --fail-on (default: high), 1 something found, 2 could not scan.`;

async function main(argv: string[]): Promise<number> {
  let target: string | undefined;
  let json = false;
  let color = process.stdout.isTTY === true && !process.env.NO_COLOR;
  let failOn: Severity = "high";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--no-color") color = false;
    else if (a === "--fail-on") {
      const v = argv[++i] as Severity;
      if (!SEVERITIES.includes(v)) return usage(`--fail-on must be one of: ${SEVERITIES.join(", ")}`);
      failOn = v;
    } else if (a === "-h" || a === "--help") {
      console.log(USAGE);
      return 0;
    } else if (a.startsWith("-")) return usage(`unknown option ${a}`);
    else if (target === undefined) target = a;
    else return usage("give exactly one folder or zip file");
  }
  if (target === undefined) return usage("nothing to check");

  let tree: Tree;
  const st = await stat(target);
  if (st.isDirectory()) tree = await dirTree(target);
  else if (st.size > 512 * 1024 * 1024) throw new Error("archive is larger than 512 MB");
  else tree = await zipTree(new Uint8Array(await readFile(target)), target);

  const findings = await scan(tree, RULES, TREE_RULES);
  if (json) console.log(JSON.stringify({ version: 1, source: tree.source, findings }, null, 2));
  else process.stdout.write(renderText(findings, tree.source, color));

  const threshold = SEVERITIES.indexOf(failOn);
  return findings.some((f) => SEVERITIES.indexOf(f.severity) >= threshold) ? 1 : 0;
}

function usage(problem: string): number {
  console.error(`takehome-check: ${problem}\n\n${USAGE}`);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`takehome-check: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  },
);
