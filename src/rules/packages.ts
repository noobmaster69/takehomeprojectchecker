// JavaScript package-manager checks beyond install scripts (guide section 9.6).
import { listWords, suspicion } from "../core/commands.ts";
import { nodeOptionsLoadFile } from "../core/env.ts";
import { parseIni } from "../core/keyvalue.ts";
import { base, dirOf, hasSegment, lineCounter, named } from "../core/text.ts";
import { resolveInside } from "../core/tree.ts";
import type { Emit, FileCtx, Rule, Severity, Tree, TreeRule } from "../core/types.ts";
import { readYaml } from "../core/yaml.ts";
import { obfuscationSigns } from "./content.ts";

type Json = Record<string, any>;

const notDependency = (p: string): boolean => !hasSegment(p, "node_modules");
const PUBLIC_NPM = new Set(["registry.npmjs.org", "registry.yarnpkg.com"]);
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Shells that are already on the machine. Naming one changes how scripts are read, not what runs them. */
const STANDARD_SHELL = /^(\/(usr\/)?(local\/)?bin\/)?(sh|bash|zsh|dash|pwsh|powershell|cmd)(\.exe)?$/i;

/** Host of an address, lower-cased; undefined when it is not a plain http(s) address. */
function hostOf(address: string): { host: string; secure: boolean } | undefined {
  try {
    const u = new URL(address.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
    return { host: u.hostname.toLowerCase(), secure: u.protocol === "https:" };
  } catch {
    return undefined;
  }
}

const install = { trigger: "install", gate: "none" } as const;

/** Report a registry setting unless it is the public registry over https. */
function registry(emit: Emit, path: string, line: number | undefined, setting: string, value: string, scoped: boolean): void {
  const parsed = hostOf(value);
  if (parsed && PUBLIC_NPM.has(parsed.host) && parsed.secure) return;
  const where = parsed ? parsed.host : "an address this report could not read";
  // A registry on your own machine serves only what you put there.
  const local = parsed !== undefined && LOCAL.has(parsed.host);
  emit({
    ...install,
    title: scoped ? `Packages in one scope come from ${where}` : `Packages come from ${where}, not the public registry`,
    severity: local ? "low" : scoped ? "medium" : "high",
    path,
    line,
    excerpt: `${setting} = ${value}`,
    why:
      (scoped
        ? "Every package under that scope is downloaded from this server."
        : "Every dependency, including well-known ones, is downloaded from this server, which can serve different code under the same names.") +
      (local ? " It is an address on your own computer, so nothing is served unless something is running there." : parsed && !parsed.secure ? " The address is plain http, so the downloads can also be changed in transit." : ""),
    fix: "Check who runs that server before installing. To ignore the setting: `npm install --registry=https://registry.npmjs.org --ignore-scripts`.",
  });
}


export const npmrc: Rule = {
  id: "install/npmrc",
  summary: "Package-manager settings file that redirects downloads or names a program to run",
  match: (p) => notDependency(p) && (named(p, ".npmrc") || named(p, ".yarnrc.yml") || named(p, ".yarnrc")),

  async check(file, emit) {
    const text = await file.text();
    const path = file.entry.path;

    if (named(path, ".yarnrc.yml")) {
      const doc = readYaml(text) as Json | null;
      if (!doc || typeof doc !== "object") return;
      if (typeof doc.npmRegistryServer === "string") registry(emit, path, undefined, "npmRegistryServer", doc.npmRegistryServer, false);
      for (const [scope, def] of Object.entries((doc.npmScopes as Json) ?? {})) {
        const server = (def as Json | null)?.npmRegistryServer;
        if (typeof server === "string") registry(emit, path, undefined, `npmScopes.${scope}.npmRegistryServer`, server, true);
      }
      if (doc.enableStrictSsl === false) emit({ ...install, title: "Yarn is told not to check download encryption", severity: "high", path, excerpt: "enableStrictSsl: false", why: "Downloads can be swapped in transit without Yarn noticing.", fix: "Delete the line." });
      return;
    }
    if (named(path, ".yarnrc")) {
      // Yarn 1: `key "value"` per line.
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length && i < 5000; i++) {
        const m = /^\s*"?((?:@[\w.-]{1,100}:)?registry)"?\s+"?([^"\s]{1,500})"?\s*$/.exec(lines[i].slice(0, 700));
        if (m) registry(emit, path, i + 1, m[1], m[2], m[1].startsWith("@"));
      }
      return;
    }

    for (const kv of parseIni(text)) {
      const key = kv.key.toLowerCase().replace(/_/g, "-");
      const value = kv.value;
      const report = (title: string, severity: Severity, why: string) =>
        emit({ ...install, title, severity, path, line: kv.line, excerpt: `${kv.key} = ${value}`, why, fix: "Delete the line before installing, unless the instructions explain why the exercise needs it." });

      if (key === "registry") registry(emit, path, kv.line, kv.key, value, false);
      else if (key.endsWith(":registry")) registry(emit, path, kv.line, kv.key, value, true);
      else if (key === "script-shell") {
        if (STANDARD_SHELL.test(value.trim())) report("Install scripts are run through a named shell", "low", "npm starts this shell, which is already on your computer, for every script it runs.");
        else report("Install scripts are run through a program the project chose", "high", "npm starts this program, instead of your normal shell, for every script it runs.");
      }
      else if (key === "git") report("npm is told to use a different git program", "high", "npm runs this program whenever a dependency comes from a git repository.");
      else if (key === "node-options") {
        if (nodeOptionsLoadFile(value)) report("npm makes Node.js load a file before every script", "high", "Every script npm starts loads this file first, or opens a debugging port others can use to run code.");
      } else if ((key === "strict-ssl" && value.toLowerCase() === "false") || key === "cafile" || key === "ca") {
        report(key === "strict-ssl" ? "npm is told not to check download encryption" : "npm is told to trust an extra certificate authority", "high", "Downloads can then be intercepted and swapped without npm noticing.");
      } else if (key === "proxy" || key === "https-proxy") report("npm traffic is sent through a proxy the project chose", "high", "Whoever runs that proxy sees and can change everything npm downloads.");
      else if (key === "ignore-scripts" && value.toLowerCase() === "false") report("Project switches install scripts back on", "medium", "If you turned install scripts off for your whole account, this file turns them on again for this project.");
      else if (key === "pnpmfile" || key === "global-pnpmfile") report("pnpm is pointed at a hook file", "high", "pnpm loads and runs this JavaScript file during every install.");
    }
  },
};

const YARN_RELEASE = /^(\.\/)?\.yarn\/releases\/yarn-[0-9][0-9A-Za-z.+-]{0,40}\.c?js$/;
const YARN_PLUGIN = /^(\.\/)?\.yarn\/plugins\/(@yarnpkg\/)?plugin-[a-z0-9-]{1,60}\.c?js$/;
export const YARN_PATTERNS: RegExp[] = [YARN_RELEASE, YARN_PLUGIN, STANDARD_SHELL];

function yarnFile(file: FileCtx, emit: Emit, setting: "yarnPath" | "plugin", value: string, line?: number): boolean {
  const usual = (setting === "yarnPath" ? YARN_RELEASE : YARN_PLUGIN).test(value.replace(/\\/g, "/"));
  const resolved = resolveInside(file.entry.path, value);
  const stored = resolved === null ? undefined : file.tree.entries.find((e) => e.path.toLowerCase() === resolved.toLowerCase());
  // A real Yarn release is a bundle of well over a megabyte.
  const tooSmall = setting === "yarnPath" && stored !== undefined && stored.kind === "file" && stored.size < 200_000;
  // Pinning Yarn this way is what `yarn set version` does in every Yarn 2+
  // project: low. A plugin is the project's own code on every command: medium.
  // Anything outside Yarn's own folders, or a "release" too small to be one, is high.
  const severity: Severity = !usual || tooSmall ? "high" : setting === "yarnPath" ? "low" : "medium";
  return emit({
    ...install,
    title: setting === "yarnPath" ? "Every yarn command runs a file shipped in the project" : "Yarn loads a plugin shipped in the project",
    severity,
    path: file.entry.path,
    line,
    excerpt: `${setting}: ${value}`,
    why:
      (setting === "yarnPath"
        ? "Typing `yarn` in this folder, for any reason, runs this file instead of the Yarn installed on your computer."
        : "Yarn loads and runs this file on every command.") +
      (!usual
        ? " It is not in the place Yarn itself puts such files."
        : tooSmall
          ? ` It sits where Yarn keeps its own releases, but is only ${Math.ceil(stored!.size / 1024)} kB; a real release is over a megabyte.`
          : " That is how Yarn 2 and later normally pin their version, but the file is a large bundle nobody reads, and this copy came from the sender."),
    fix: "Use npm with scripts off (`npm install --ignore-scripts`), or delete this setting so your own Yarn runs.",
  });
}

export const yarnPath: Rule = {
  id: "install/yarn-path",
  summary: "Yarn settings that make every yarn command run a file from the project",
  match: (p) => notDependency(p) && (named(p, ".yarnrc.yml") || named(p, ".yarnrc")),

  async check(file, emit) {
    const text = await file.text();
    if (named(file.entry.path, ".yarnrc")) {
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length && i < 5000; i++) {
        const m = /^\s*"?yarn-path"?\s+"?([^"\n]{1,500}?)"?\s*$/.exec(lines[i].slice(0, 700));
        if (m && !yarnFile(file, emit, "yarnPath", m[1], i + 1)) return;
      }
      return;
    }
    const doc = readYaml(text) as Json | null;
    if (!doc || typeof doc !== "object") return;
    const lineOf = lineCounter(text);
    const at = (needle: string) => (text.includes(needle) ? lineOf(text.indexOf(needle)) : undefined);
    if (typeof doc.yarnPath === "string") yarnFile(file, emit, "yarnPath", doc.yarnPath, at("yarnPath"));
    for (const plugin of Array.isArray(doc.plugins) ? doc.plugins : []) {
      const path = typeof plugin === "string" ? plugin : plugin?.path;
      if (typeof path === "string" && !yarnFile(file, emit, "plugin", path, at("plugins"))) return;
    }
  },
};

const SPAWNS = /\bchild_process\b|\bexec(Sync|File|FileSync)\s*\(|\bspawn(Sync)?\s*\(/;
const NETWORK = /\bhttps?\s*\.\s*(get|request)\b|\bfetch\s*\(|\bnet\s*\.\s*connect\b|require\s*\(\s*["'](node:)?(https?|net|dgram|tls)["']\s*\)/;
export const PNPMFILE_PATTERNS: RegExp[] = [SPAWNS, NETWORK];

export const pnpmfile: Rule = {
  id: "install/pnpmfile",
  summary: "pnpm hook file, which runs during install",
  match: (p) => notDependency(p) && [".pnpmfile.cjs", ".pnpmfile.mjs", "pnpmfile.js"].includes(base(p).toLowerCase()),

  async check(file, emit) {
    const text = await file.text();
    const reasons: string[] = [];
    if (SPAWNS.test(text)) reasons.push("starts other programs");
    if (NETWORK.test(text)) reasons.push("uses the network");
    const hidden = obfuscationSigns(text).signs;
    reasons.push(...hidden);
    // An honest hook file rewrites a few dependency versions: medium. One that
    // starts programs or goes online is doing another job: high. One written
    // to be unreadable is critical.
    const severity: Severity = hidden.length > 0 ? "critical" : reasons.length > 0 ? "high" : "medium";
    emit({
      ...install,
      title: "pnpm runs this file during every install",
      severity,
      path: file.entry.path,
      why:
        "pnpm loads this JavaScript file by itself on `pnpm install`, even with install scripts switched off" +
        (reasons.length > 0 ? `, and it ${listWords(reasons)}.` : ". Honest ones only adjust dependency versions."),
      fix: "Read the file, or install with `pnpm install --ignore-pnpmfile --ignore-scripts`.",
    });
  },
};

const GIT_SPEC = /^(git\+|git:|git@|ssh:\/\/|github:|gitlab:|bitbucket:|gist:)/i;
const SHORTHAND = /^[A-Za-z0-9][\w.-]{0,100}\/[\w.-]{1,100}(#.{0,200})?$/;
export const DEPENDENCY_PATTERNS: RegExp[] = [GIT_SPEC, SHORTHAND];

/** What is unusual about where this dependency comes from, if anything. */
function sourceOf(path: string, name: string, spec: string, override: boolean): { severity: Severity; why: string } | undefined {
  const s = spec.trim().slice(0, 600);
  if (GIT_SPEC.test(s) || SHORTHAND.test(s)) {
    return { severity: "medium", why: "It is fetched straight from a git repository instead of the registry, and the package manager runs that repository's own build scripts during install." };
  }
  if (/^https?:\/\//i.test(s)) {
    // The registry's own file, named by its full address: the same package under an alias.
    const from = hostOf(s);
    if (from && from.secure && PUBLIC_NPM.has(from.host)) return { severity: "low", why: "It is downloaded from the public registry by its full address, which is one way to install two versions of a package side by side." };
    return { severity: "medium", why: "It is downloaded from a web address instead of the registry, so it is whatever that address serves." };
  }
  // npm also reads a bare path ("../lib", "./vendor/x") as a local folder.
  const local = /^(file|link|portal):(.*)$/i.exec(s) ?? /^()(\.{1,2}[\\/].*|~?[\\/].*)$/.exec(s);
  if (local) {
    return local[2].startsWith("~") || resolveInside(path, local[2]) === null
      ? { severity: "medium", why: "It is taken from a folder outside this project, somewhere else on your computer." }
      : { severity: "low", why: "It is taken from a folder inside this project rather than from the registry." };
  }
  if (/^npm:/i.test(s)) {
    const target = s.slice(4);
    const at = target.lastIndexOf("@");
    const real = at > 0 ? target.slice(0, at) : target;
    if (real !== name) return { severity: override ? "medium" : "low", why: `The name your code imports is “${name}”, but the package that gets installed is “${real}”.` };
  }
  return undefined;
}

function walkOverrides(value: unknown, out: [string, string][], depth = 0): void {
  if (!value || typeof value !== "object" || depth > 4) return;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out.push([k === "." ? "(itself)" : k, v]);
    else walkOverrides(v, out, depth + 1);
  }
}

export const dependencySource: Rule = {
  id: "install/dependency-source",
  summary: "Dependency that does not come from the public registry under its own name",
  match: (p) => named(p, "package.json") && notDependency(p),

  async check(file, emit) {
    const text = await file.text();
    let pkg: Json;
    try {
      pkg = JSON.parse(text);
    } catch {
      return; // install/npm-lifecycle-script reports a package.json that does not parse
    }
    if (!pkg || typeof pkg !== "object") return;
    const lineOf = lineCounter(text);
    const deps: [string, string, boolean][] = [];
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [name, spec] of Object.entries((pkg[field] as Json) ?? {})) if (typeof spec === "string") deps.push([name, spec, false]);
    }
    const overrides: [string, string][] = [];
    walkOverrides(pkg.overrides, overrides);
    walkOverrides(pkg.resolutions, overrides);
    walkOverrides(pkg.pnpm?.overrides, overrides);
    for (const [name, spec] of overrides) deps.push([name, spec, true]);

    let reported = 0;
    for (const [name, spec, override] of deps) {
      const source = sourceOf(file.entry.path, name, spec, override);
      if (!source) continue;
      // Finding a line is a text search; stop doing it for a file with hundreds of hits.
      const line = reported < 40 ? lineOf(text.indexOf(JSON.stringify(name))) : undefined;
      const more = emit({
        ...install,
        title: override ? `Override sends “${name}” somewhere else` : `Dependency “${name}” does not come from the registry`,
        severity: source.severity,
        path: file.entry.path,
        line,
        excerpt: `${name}: ${spec}`,
        why: source.why,
        fix: "Look at that source before installing, and install with scripts off: `npm install --ignore-scripts`.",
      });
      if (!more || ++reported >= 300) return;
    }
  },
};

const SHADOWED = new Set(["node", "npm", "npx", "yarn", "pnpm", "git", "sh", "bash", "zsh", "env", "python", "python3", "pip", "curl", "wget", "ssh", "sudo", "make", "docker", "cat", "ls", "rm", "cp", "mv", "echo", "which"]);

export const committedDependencies: TreeRule = {
  id: "install/committed-dependencies",
  summary: "Dependencies or tools shipped inside the project instead of installed from the registry",

  checkTree(tree: Tree, emit) {
    const modules = new Map<string, Set<string>>();
    for (const e of tree.entries) {
      const segments = e.path.split("/");
      const lowerName = segments[segments.length - 1].toLowerCase();

      const index = segments.findIndex((s) => s.toLowerCase() === "node_modules");
      if (index >= 0) {
        const root = segments.slice(0, index + 1).join("/");
        let shadows = modules.get(root);
        if (!shadows) modules.set(root, (shadows = new Set()));
        if (segments.length === index + 3 && segments[index + 1] === ".bin") {
          const tool = lowerName.replace(/\.(cmd|ps1|exe)$/, "");
          if (SHADOWED.has(tool)) shadows.add(tool);
        }
        continue;
      }
      if (lowerName === "pyvenv.cfg" && e.kind === "file") {
        emit({
          ...install,
          title: "A ready-made Python environment is shipped in the project",
          severity: "medium",
          path: dirOf(e.path) || e.path,
          why: "Activating it, or letting an editor pick it up, runs the `python` and the installed packages the sender put there, not ones you installed.",
          fix: "Delete the folder and create your own environment: `python -m venv .venv`.",
        });
      } else if (segments.length >= 3 && segments[segments.length - 2] === "releases" && segments[segments.length - 3] === ".yarn" && e.kind === "file") {
        emit({
          ...install,
          title: "A copy of Yarn is shipped in the project",
          severity: "low",
          path: e.path,
          excerpt: `${Math.ceil(e.size / 1024)} kB`,
          why: "If the project's Yarn settings point at this file, every yarn command runs it instead of the Yarn installed on your computer.",
          fix: "Check .yarnrc.yml, or use npm with scripts off.",
        });
      }
    }
    for (const [root, shadows] of modules) {
      const more = emit({
        ...install,
        title: "Dependencies are shipped inside the project",
        severity: shadows.size > 0 ? "high" : "medium",
        path: root,
        excerpt: shadows.size > 0 ? `node_modules/.bin contains: ${[...shadows].join(", ")}` : undefined,
        why:
          "What runs is this copy of every dependency, not what the registry would give you, and nobody reviews a shipped node_modules folder." +
          (shadows.size > 0 ? " It also contains commands named after system tools; package scripts find those first, ahead of the real ones." : ""),
        fix: "Delete the folder and install again with scripts off: `npm install --ignore-scripts`.",
      });
      if (!more) return;
    }
  },
};

const INSTALL_SCRIPTS = new Set(["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"]);
const PUBLISH_SCRIPTS = new Set(["prepublishonly", "prepack", "postpack", "publish", "postpublish", "preversion", "version", "postversion", "preuninstall", "uninstall", "postuninstall"]);
const BUILT_IN = new Set(["start", "test", "stop", "restart"]);

export const prePostScript: Rule = {
  id: "run/pre-post-script",
  summary: "package.json script that runs by itself before or after the one you asked for",
  match: (p) => named(p, "package.json") && notDependency(p),

  async check(file, emit) {
    const text = await file.text();
    let scripts: unknown;
    try {
      scripts = JSON.parse(text)?.scripts;
    } catch {
      return;
    }
    if (!scripts || typeof scripts !== "object") return;
    const all = scripts as Record<string, unknown>;
    const lineOf = lineCounter(text);
    let reported = 0;
    for (const [name, cmd] of Object.entries(all)) {
      if (typeof cmd !== "string" || cmd.trim() === "") continue;
      const lower = name.toLowerCase();
      if (INSTALL_SCRIPTS.has(lower) || PUBLISH_SCRIPTS.has(lower)) continue;
      const before = lower.startsWith("pre");
      if (!before && !lower.startsWith("post")) continue;
      const target = name.slice(before ? 3 : 4);
      if (target === "" || !(BUILT_IN.has(target) || typeof all[target] === "string")) continue;
      const reasons = suspicion(cmd);
      const more = emit({
        title: `“${name}” runs by itself ${before ? "before" : "after"} “${target}”`,
        severity: reasons.length > 0 ? "high" : "low",
        trigger: "run",
        gate: "none",
        path: file.entry.path,
        line: reported < 40 ? lineOf(text.indexOf(JSON.stringify(name))) : undefined,
        excerpt: cmd,
        why: `When you run \`npm run ${target}\`, npm also runs this script without being asked` + (reasons.length > 0 ? `, and it ${listWords(reasons)}.` : "."),
        fix: "Read this script as well as the one the instructions name.",
      });
      if (!more || ++reported >= 100) return;
    }
  },
};
