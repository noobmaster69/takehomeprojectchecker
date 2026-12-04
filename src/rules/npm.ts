import { hasSegment, named } from "../core/text.ts";
import type { Rule, Severity } from "../core/types.ts";

/** Scripts npm, yarn, pnpm and bun run by themselves during `install` in the project root. */
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"];

/** Things that have no business in an install script. Each pattern is linear-time. */
const SUSPICIOUS: [RegExp, string][] = [
  [/\b(curl|wget|Invoke-WebRequest|iwr)\b/i, "downloads something"],
  [/\b(node|bun|deno)\s+(-e|--eval|-p|--print)\b/, "runs inline JavaScript"],
  [/\bpython3?\s+-c\b/, "runs inline Python"],
  [/\|\s*(sh|bash|zsh|node|python3?)\b/, "pipes text into an interpreter"],
  [/\b(base64|atob|eval|fromCharCode)\b/, "decodes or evaluates hidden text"],
  [/\b(powershell|pwsh|cmd(\.exe)?\s+\/c|osascript)\b/i, "starts a system shell"],
  [/(^|[\s"'=/])\.[A-Za-z0-9_-]+\/[^\s"']+\.(c?js|mjs|sh|py)\b/, "runs a file from a hidden folder"],
  [/\bnohup\b|&\s*$|\bdisown\b|\bstart\s+\/b\b/i, "keeps running in the background"],
];

/** Common, boring install scripts. Still reported, at low severity. */
const WELL_KNOWN = /^(husky( install)?|patch-package|lefthook install|simple-git-hooks|node-gyp rebuild|prisma generate|ngcc|nuxt prepare|is-ci \|\| husky( install)?|npx only-allow (pnpm|yarn|npm|bun))$/;

export const npmInstallScripts: Rule = {
  id: "install/npm-lifecycle-script",
  summary: "package.json script that runs during install",
  // Dependencies' own package.json files are a different problem (see install/committed-dependencies).
  match: (p) => named(p, "package.json") && !hasSegment(p, "node_modules"),

  async check(file, emit) {
    const text = await file.text();
    let pkg: any;
    try {
      pkg = JSON.parse(text);
    } catch {
      throw new Error("package.json is not valid JSON");
    }
    const scripts = pkg?.scripts;
    if (!scripts || typeof scripts !== "object") return;

    for (const name of INSTALL_SCRIPTS) {
      const cmd = scripts[name];
      if (typeof cmd !== "string" || cmd.trim() === "") continue;

      const reasons = SUSPICIOUS.filter(([re]) => re.test(cmd)).map(([, label]) => label);
      let severity: Severity = "medium";
      if (reasons.length > 0) severity = "critical";
      else if (WELL_KNOWN.test(cmd.trim())) severity = "low";

      emit({
        title: `"${name}" script runs during install`,
        severity,
        trigger: "install",
        gate: "none",
        path: file.entry.path,
        line: lineOfKey(text, name),
        excerpt: cmd,
        why:
          `Your package manager runs this by itself when you install dependencies` +
          (reasons.length ? `, and it ${reasons.join(", ")}.` : "."),
        fix: "Read what the command does first, or install with scripts off: `npm install --ignore-scripts`.",
      });
    }
  },
};

function lineOfKey(text: string, key: string): number | undefined {
  const idx = text.indexOf(`"${key}"`);
  if (idx < 0) return undefined;
  let line = 1;
  for (let i = 0; i < idx; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}
