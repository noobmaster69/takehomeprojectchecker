import { suspicion } from "../core/commands.ts";
import { hasSegment, named } from "../core/text.ts";
import type { Rule, Severity } from "../core/types.ts";

/** Scripts npm, yarn, pnpm and bun run by themselves during `install` in the project root. */
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"];

/** Common, boring install scripts. Still reported, at low severity. */
const WELL_KNOWN =
  /^(husky( install)?|patch-package( --error-on-(warn|fail)){0,2}|(npx )?lefthook install|simple-git-hooks|node-gyp rebuild|node-gyp-build|prebuild-install( [\w=. -]{0,80})?|node-pre-gyp install( --fallback-to-build)?|prisma generate|ngcc|nuxt prepare|nuxi prepare|svelte-kit sync|is-ci \|\| husky( install)?|npx only-allow (pnpm|yarn|npm|bun)|opencollective-postinstall|tsc( -b| --build)?( -p [\w./-]{1,60})?|tshy|ts-patch install( -s)?|electron-builder install-app-deps|lerna bootstrap|pod-install)$/;

/** Clearing out a build folder inside the project before building. */
const CLEAN = /^(?:rimraf|del-cli|del|rm -rf|rm -fr)((?: [\w@][\w./@-]{0,60}){1,6})$/;

/** `npm run build` and friends: the script that really runs is another one in the same file. */
const DELEGATES = /^(?:npm run|npm run-script|yarn run|yarn|pnpm run|pnpm|bun run)\s+([\w:.-]{1,60})$/;

/** Printing a fixed message: no variables, no redirection, nothing run. */
const ECHO = /^echo [\w@ .,:!?\/'"=+-]{0,200}$/;

/** "Only in a git checkout" and "never fail the install" wrappers around a command. */
const GIT_GUARD = /^if \[ -d \.git \]; then (.{1,200}?);? fi$/;
const NEVER_FAIL = / ?\|\| ?(true|exit 0)$/;

export const NPM_PATTERNS: RegExp[] = [WELL_KNOWN, CLEAN, DELEGATES, ECHO, GIT_GUARD, NEVER_FAIL];

const steps = (cmd: string): string[] => cmd.slice(0, 4000).split("&&").slice(0, 20).map((part) => part.trim());

/**
 * The commands an install script ends up running: `a && b` is two commands, and
 * a command that only calls another script is replaced by that script (one level).
 */
function resolve(cmd: string, scripts: Record<string, unknown>): { parts: string[]; via: string[] } {
  const via: string[] = [];
  const parts = steps(cmd).flatMap((part) => {
    const target = DELEGATES.exec(part)?.[1];
    const other = target === undefined ? undefined : scripts[target];
    if (target === undefined || typeof other !== "string" || other.trim() === "") return [part];
    via.push(target);
    return steps(other);
  });
  return { parts, via };
}

/** Is this one step a recognised, boring command? */
function boring(part: string): boolean {
  const s = part.slice(0, 300).replace(GIT_GUARD, "$1").trim().replace(NEVER_FAIL, "").trim();
  if (WELL_KNOWN.test(s) || ECHO.test(s)) return true;
  const clean = CLEAN.exec(s);
  return clean !== null && !clean[1].includes("..");
}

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

      // Judge what really runs: the command itself and any script it hands over to.
      const { parts, via } = resolve(cmd, scripts);
      const reasons = [...new Set([cmd, ...parts].flatMap((c) => suspicion(c)))];
      let severity: Severity = "medium";
      if (reasons.length > 0) severity = "critical";
      else if (parts.every(boring)) severity = "low";

      emit({
        title: `"${name}" script runs during install`,
        severity,
        trigger: "install",
        gate: "none",
        path: file.entry.path,
        line: lineOfKey(text, name),
        excerpt: via.length > 0 && reasons.length > 0 ? `${cmd}   (which runs: ${parts.join(" && ")})` : cmd,
        why:
          `Your package manager runs this by itself when you install dependencies` +
          (reasons.length ? `, and it ${reasons.join(", ")}.` : via.length > 0 ? `. It hands over to the “${via.join("”, “")}” script in the same file.` : "."),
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
