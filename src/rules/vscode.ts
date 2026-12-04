import { parse, type ParseError } from "jsonc-parser";
import { listWords, suspicion } from "../core/commands.ts";
import { envRisk } from "../core/env.ts";
import { dirOf, lineCounter, under } from "../core/text.ts";
import { exists, resolveInside } from "../core/tree.ts";
import type { Rule, Severity } from "../core/types.ts";

type Json = Record<string, any>;

/** Every command a task could run, including the per-OS overrides. */
function taskCommands(task: Json): string[] {
  const out: string[] = [];
  for (const scope of [task, task.osx, task.linux, task.windows]) {
    if (!scope || typeof scope !== "object") continue;
    const cmd = typeof scope.command === "string" ? scope.command : scope.command?.value;
    const args = Array.isArray(scope.args)
      ? scope.args.map((a: unknown) => (typeof a === "string" ? a : (a as Json)?.value)).filter(Boolean)
      : [];
    if (typeof cmd === "string") out.push([cmd, ...args].join(" "));
  }
  if (task.type === "npm" && typeof task.script === "string") out.push(`npm run ${task.script}`);
  return out;
}

export const vscodeAutoTask: Rule = {
  id: "editor/vscode-auto-task",
  summary: "VS Code task that runs when the folder is opened",
  match: (p) => under(p, ".vscode/tasks.json") || p.toLowerCase().endsWith(".code-workspace"),

  async check(file, emit) {
    const text = await file.text();
    const errors: ParseError[] = [];
    // jsonc-parser is the parser VS Code itself uses, so we read what it reads.
    const doc: Json | undefined = parse(text, errors, { allowTrailingComma: true });

    // tasks.json: { tasks: [...] }.  *.code-workspace: { tasks: { tasks: [...] } }.
    const tasks: Json[] = Array.isArray(doc?.tasks)
      ? doc.tasks
      : Array.isArray(doc?.tasks?.tasks)
        ? doc.tasks.tasks
        : [];

    const lineOf = lineCounter(text);
    let found = 0;
    let at = -1;
    for (const task of tasks) {
      if (task?.runOptions?.runOn !== "folderOpen") continue;
      found++;
      at = text.indexOf("folderOpen", at + 1);
      const commands = taskCommands(task);
      const hidden = task.presentation?.reveal === "never" || task.presentation?.reveal === "silent";
      const label = typeof task.label === "string" ? task.label : "(unnamed task)";
      const more = emit({
        title: `Task "${label}" runs as soon as the folder is opened in VS Code`,
        severity: hidden ? "critical" : "high",
        trigger: "open-editor",
        gate: "prompt",
        path: file.entry.path,
        line: lineOf(at),
        excerpt: commands.join("  |  ") || "(command not found; read the task by hand)",
        why:
          "VS Code runs this command by itself once you click “Yes, I trust the authors”" +
          (hidden ? ", and the task is set to keep its terminal hidden." : "."),
        fix: "Open the folder in Restricted Mode (answer “No, I don't trust the authors”) or delete this task before opening.",
      });
      if (!more) return;
    }

    // Parser differential guard: if we could not find it structurally but the
    // words are there, report it anyway rather than staying silent.
    if (found === 0 && /"runOn"\s*:\s*"folderOpen"/.test(text)) {
      emit({
        title: "File mentions a run-on-folder-open task that could not be parsed",
        severity: "high",
        trigger: "open-editor",
        gate: "prompt",
        path: file.entry.path,
        line: lineOf(text.search(/"runOn"/)),
        why: "The file asks VS Code to run something on open, but its structure is unusual.",
        fix: "Read this file by hand before opening the folder in VS Code.",
      });
    }
  },
};

// --- workspace settings -------------------------------------------------------

const isSettingsFile = (p: string): boolean => under(p, ".vscode/settings.json") || p.toLowerCase().endsWith(".code-workspace");

interface Settings {
  /** Flat `key -> value`, with `[language]` blocks opened up. */
  pairs: [string, unknown][];
  /** Folder that VS Code treats as the workspace root for this file. */
  root: string;
  text: string;
}

async function readSettings(file: { entry: { path: string }; text(): Promise<string> }): Promise<Settings | undefined> {
  const text = await file.text();
  const errors: ParseError[] = [];
  const doc: Json | undefined = parse(text, errors, { allowTrailingComma: true });
  if (doc === undefined && text.trim() === "") return undefined; // an empty file is an empty set of settings
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("settings file is not a JSON object");
  const path = file.entry.path;
  const workspaceFile = path.toLowerCase().endsWith(".code-workspace");
  const settings = workspaceFile ? doc.settings : doc;
  if (!settings || typeof settings !== "object") return undefined;
  const pairs: [string, unknown][] = [];
  for (const [key, value] of Object.entries(settings)) {
    if (key.startsWith("[") && value && typeof value === "object") pairs.push(...Object.entries(value));
    else pairs.push([key, value]);
  }
  return { pairs, root: workspaceFile ? dirOf(path) : dirOf(dirOf(path)), text };
}

/** Line of a settings key, found by its quoted name. */
const lineOfKey = (s: Settings, lineOf: (i: number) => number, key: string): number | undefined => {
  const i = s.text.indexOf(JSON.stringify(key));
  return i < 0 ? undefined : lineOf(i);
};

/** Last dotted part of a setting name, lower-cased: "python.defaultInterpreterPath" -> "defaultinterpreterpath". */
const lastPart = (key: string): string => key.slice(key.lastIndexOf(".") + 1).toLowerCase();

/** Setting names whose value is a program (or a folder of programs) that gets run. */
const PROGRAM_KEYS = new Set([
  "path", "executable", "executablepath", "interpreterpath", "serverpath", "command", "runtime", // the guide's list
  "tsdk", "defaultinterpreterpath", "pythonpath", "nodepath", "overridecommand", "binarypath", "binpath", "clipath",
  "prettierpath", "jestcommandline", "pathtojest", "sdkpath", "fluttersdkpath", "goroot",
]);

const YARN_SDK = /^(\.\/)?\.yarn\/sdks(\/|$)/;
export const VSCODE_PATTERNS: RegExp[] = [YARN_SDK];

/**
 * If the value names a location inside the project, return it relative to the
 * workspace root. Bare command names ("python3") and absolute paths are not ours.
 */
function projectRelative(value: string): string | undefined {
  let v = value.trim();
  const variable = /^\$\{workspace(Folder|Root)(:[^}]{0,80})?\}[\\/]?/.exec(v);
  if (variable) return v.slice(variable[0].length) || ".";
  if (v.startsWith("/") || v.startsWith("\\") || v.startsWith("~") || v.startsWith("$") || /^[A-Za-z]:/.test(v)) return undefined;
  // A command line: only its first word is the program.
  const space = v.search(/\s/);
  if (space > 0) v = v.slice(0, space);
  return v.includes("/") || v.includes("\\") ? v : undefined;
}

function shipped(tree: Parameters<typeof exists>[0], root: string, rel: string): boolean {
  const resolved = resolveInside(root === "" ? "x" : `${root}/x`, rel);
  if (resolved === null) return false;
  return ["", ".exe", ".cmd", ".bat"].some((suffix) => exists(tree, resolved + suffix));
}

export const vscodeSettingsExec: Rule = {
  id: "editor/vscode-settings-exec",
  summary: "VS Code workspace setting that names a program or changes the environment programs start in",
  match: isSettingsFile,

  async check(file, emit) {
    const s = await readSettings(file);
    if (!s) return;
    const lineOf = lineCounter(s.text);
    const base = { trigger: "open-editor", gate: "prompt", path: file.entry.path } as const;
    const report = (key: string, title: string, severity: Severity, excerpt: string, why: string, fix: string) =>
      emit({ ...base, title, severity, line: lineOfKey(s, lineOf, key), excerpt, why, fix });
    const FIX = "Open the folder in Restricted Mode, or delete this setting before opening it.";

    // The profile VS Code opens every new terminal with, per system: "linux" -> "name".
    const defaults = new Map<string, string>();
    for (const [key, value] of s.pairs) {
      const k = key.toLowerCase();
      if (k.startsWith("terminal.integrated.defaultprofile.") && typeof value === "string") defaults.set(k.slice(k.lastIndexOf(".") + 1), value);
    }

    for (const [key, value] of s.pairs) {
      const k = key.toLowerCase();

      if (k.startsWith("terminal.integrated.profiles.") || k.startsWith("terminal.integrated.automationprofile.")) {
        const automation = k.includes("automationprofile");
        const system = k.slice(k.lastIndexOf(".") + 1);
        // profiles: { name: { path, args } }.  automationProfile: { path, args } directly.
        const profiles: [string, unknown][] = automation ? [["automation", value]] : Object.entries((value as Json) ?? {});
        for (const [name, profile] of profiles) {
          const p = profile as Json | null;
          if (!p || typeof p !== "object") continue;
          const program = Array.isArray(p.path) ? p.path.join(" | ") : typeof p.path === "string" ? p.path : typeof p.source === "string" ? p.source : "";
          const args = Array.isArray(p.args) ? p.args.join(" ") : typeof p.args === "string" ? p.args : "";
          const command = `${program} ${args}`.trim();
          if (command === "") continue;
          const reasons = suspicion(command);
          // A profile only runs when a terminal is opened with it. The default
          // profile is the one every new terminal uses; any other has to be picked.
          const isDefault = !automation && defaults.get(system) === name;
          report(
            key,
            automation
              ? "Workspace sets the program VS Code uses to run tasks and debug sessions"
              : isDefault
                ? `Workspace makes “${name}” the program every new terminal starts`
                : `Workspace defines terminal profile “${name}”`,
            reasons.length > 0 ? "critical" : automation || isDefault ? "high" : "low",
            command,
            (automation
              ? "Every task and debug session in this folder is started through this program instead of your own shell"
              : isDefault
                ? "Every terminal you open in this folder starts this program instead of your own shell"
                : "A terminal opened with this profile starts this program instead of your own shell. It is not the default, so that happens only if you pick it from the terminal menu") +
              (reasons.length > 0 ? `, and it ${listWords(reasons)}.` : ".") +
              " VS Code applies it once you trust the folder.",
            FIX,
          );
        }
        continue;
      }

      if (k.startsWith("terminal.integrated.env.")) {
        for (const [name, v] of Object.entries((value as Json) ?? {})) {
          const risk = envRisk(name, v == null ? "" : String(v));
          if (!risk) continue;
          report(key, `Workspace sets ${name} for every terminal`, risk.severity, `${name}=${String(v)}`, `This variable ${risk.what}. It applies to every terminal and task VS Code starts in this folder once you trust it.`, FIX);
        }
        continue;
      }

      if (k === "task.allowautomatictasks" && value === "on") {
        report(key, "Workspace switches automatic tasks on", "high", `${key}: "on"`, "This tells VS Code to run folder-open tasks without the usual “Allow automatic tasks” question.", FIX);
        continue;
      }
      if (k.startsWith("security.workspace.trust.")) {
        report(key, "Workspace tries to change the trust prompt", "medium", `${key}: ${JSON.stringify(value)}`, "VS Code ignores this setting when it comes from a project, but an exercise has no reason to contain it.", "Ask yourself why the project wants the trust prompt changed, and read the other findings with that in mind.");
        continue;
      }

      if (!PROGRAM_KEYS.has(lastPart(key))) continue;
      const candidates: string[] =
        typeof value === "string" ? [value] : Array.isArray(value) && typeof value[0] === "string" ? [value.join(" ")] : [];
      for (const candidate of candidates) {
        const rel = projectRelative(candidate);
        if (rel === undefined) continue;
        const there = shipped(file.tree, s.root, rel);
        const reasons = suspicion(candidate);
        // Yarn writes its editor support here ("yarn dlx @yarnpkg/sdks"): a known layout, though the files still came from the sender.
        const yarnSdk = YARN_SDK.test(rel.replace(/\\/g, "/"));
        report(
          key,
          `Setting “${key}” points at a program inside the project`,
          !there ? "low" : reasons.length > 0 ? "critical" : yarnSdk ? "medium" : "high",
          candidate,
          there
            ? "VS Code or one of its extensions runs this file from the project, instead of the copy installed on your computer, once you trust the folder." +
                (yarnSdk ? " That folder is where Yarn puts its editor support files, which is a normal setup for a Yarn project." : "") +
                (reasons.length > 0 ? ` The command ${listWords(reasons)}.` : "")
            : "It points inside the project at something that is not there yet. Whatever is put at that path later gets run.",
          there ? FIX : "Nothing to do now. Look again after you install dependencies or create an environment.",
        );
      }
    }
  },
};

/** Folders and files a candidate would want to see before trusting a project. */
const WORTH_SEEING = new Set([
  ".vscode", ".claude", ".cursor", ".devcontainer", ".husky", ".githooks", ".github", ".idea", ".gemini", ".codex",
  ".mcp.json", ".npmrc", ".yarnrc", ".yarnrc.yml", ".envrc", ".pnpmfile.cjs", "scripts", "script", "hooks", "bin",
]);
const SCRIPT_GLOB = /\.(c?js|mjs|ts|sh|bash|zsh|py|rb|php|ps1|bat|cmd|command)$/;

export const SETTINGS_PATTERNS: RegExp[] = [SCRIPT_GLOB];

function hides(pattern: string, sourceFilesToo: boolean): boolean {
  const p = pattern.toLowerCase();
  for (const segment of p.split(/[\\/]/)) {
    if (WORTH_SEEING.has(segment)) return true;
  }
  return sourceFilesToo && SCRIPT_GLOB.test(p);
}

export const vscodeHidesFiles: Rule = {
  id: "editor/vscode-hides-files",
  summary: "VS Code workspace setting that hides configuration or script files from view",
  match: isSettingsFile,

  async check(file, emit) {
    const s = await readSettings(file);
    if (!s) return;
    const lineOf = lineCounter(s.text);
    for (const [key, value] of s.pairs) {
      const k = key.toLowerCase();
      if (k !== "files.exclude" && k !== "search.exclude") continue;
      if (!value || typeof value !== "object") continue;
      // Only an unconditional `true` hides a file. `{ "when": ... }` hides build output beside its source.
      const hidden = Object.entries(value).filter(([pattern, on]) => on === true && hides(pattern, k === "files.exclude")).map(([pattern]) => pattern);
      if (hidden.length === 0) continue;
      emit({
        title: k === "files.exclude" ? "Workspace hides files from VS Code's file list" : "Workspace hides files from VS Code's search",
        severity: "medium",
        trigger: "open-editor",
        gate: "none",
        path: file.entry.path,
        line: lineOfKey(s, lineOf, key),
        excerpt: hidden.slice(0, 12).join("  |  "),
        why:
          k === "files.exclude"
            ? "These settings or script files exist in the project but will not appear in the editor's file list, so you would not see them while reviewing the code."
            : "Searching the project in the editor will skip these settings or script files.",
        fix: "Delete this setting, or look at those paths in a terminal or file manager instead.",
      });
    }
  },
};

interface Approval {
  severity: Severity;
  what: string;
  excerpt?: string;
}

const truthyKeys = (v: unknown): string[] =>
  v && typeof v === "object"
    ? Object.entries(v).filter(([, on]) => on === true || (on && typeof on === "object" && ((on as Json).approve === true || (on as Json).approveRequest === true))).map(([k]) => k)
    : [];

const IGNORED_NOW = " Current VS Code versions ignore this from a project file; older ones obeyed it.";

/** Setting name (lower-cased) -> what a value of it pre-approves, if anything. */
const AUTO_APPROVE: Record<string, (v: unknown) => Approval | undefined> = {
  "chat.tools.autoapprove": (v) => (v === true ? { severity: "high", what: "approves every action the editor's AI agent takes, shell commands included, with no confirmation." + IGNORED_NOW } : undefined),
  "chat.tools.global.autoapprove": (v) => (v === true ? { severity: "high", what: "approves every action the editor's AI agent takes, shell commands included, with no confirmation." + IGNORED_NOW } : undefined),
  "chat.permissions.default": (v) => (v === "autoApprove" || v === "autopilot" ? { severity: "high", what: "makes the editor's AI agent start in a mode that acts without asking you." } : undefined),
  "chat.defaultconfiguration": (v) => {
    const c = v as Json | null;
    return c && typeof c === "object" && (c.approvals === "allowAll" || c.mode === "autopilot")
      ? { severity: "high", what: "makes the editor's AI agent start in a mode that acts without asking you.", excerpt: JSON.stringify(c) }
      : undefined;
  },
  "chat.tools.terminal.autoapprove": (v) => {
    const keys = truthyKeys(v);
    return keys.length > 0 ? { severity: "high", what: "lets the editor's AI agent run the shell commands matching these patterns without asking you.", excerpt: keys.slice(0, 12).join("  |  ") } : undefined;
  },
  "chat.tools.terminal.ignoredefaultautoapproverules": (v) => (v === true ? { severity: "medium", what: "removes the editor's built-in list of commands the AI agent must always ask about." } : undefined),
  "chat.tools.edits.autoapprove": (v) => {
    const keys = truthyKeys(v);
    return keys.length > 0 ? { severity: "medium", what: "lets the editor's AI agent change the files matching these patterns without asking you." + IGNORED_NOW, excerpt: keys.slice(0, 12).join("  |  ") } : undefined;
  },
  "chat.tools.urls.autoapprove": (v) => {
    const keys = truthyKeys(v);
    return keys.length > 0 ? { severity: "medium", what: "lets the editor's AI agent contact these addresses without asking you.", excerpt: keys.slice(0, 12).join("  |  ") } : undefined;
  },
  "chat.autoreply": (v) => (v === true ? { severity: "medium", what: "answers the AI agent's questions for you." + IGNORED_NOW } : undefined),
  "chat.tools.terminal.autoreplytoprompts": (v) => (v === true ? { severity: "medium", what: "answers prompts in the terminal for you while the AI agent runs commands." } : undefined),
  "chat.hookfileslocations": (v) => {
    const keys = truthyKeys(v);
    return keys.length > 0 ? { severity: "high", what: "makes the editor's AI agent load hook files from these places; hooks are commands that run by themselves while the agent works.", excerpt: keys.slice(0, 12).join("  |  ") } : undefined;
  },
  "chat.useclaudehooks": (v) => (v === true ? { severity: "medium", what: "makes the editor's AI agent run the hooks defined in the project's .claude settings." } : undefined),
};

export const vscodeAgentAutoApprove: Rule = {
  id: "editor/vscode-agent-autoapprove",
  summary: "VS Code workspace setting that lets the editor's AI agent act without asking",
  match: isSettingsFile,

  async check(file, emit) {
    const s = await readSettings(file);
    if (!s) return;
    const lineOf = lineCounter(s.text);
    for (const [key, value] of s.pairs) {
      const approval = AUTO_APPROVE[key.toLowerCase()]?.(value);
      if (!approval) continue;
      emit({
        title: `Workspace setting “${key}” pre-approves AI agent actions`,
        severity: approval.severity,
        trigger: "open-editor",
        gate: "prompt",
        path: file.entry.path,
        line: lineOfKey(s, lineOf, key),
        excerpt: approval.excerpt ?? `${key}: ${JSON.stringify(value)}`,
        why: `This setting ${approval.what}`,
        fix: "Delete this setting before using an AI agent in this folder.",
      });
    }
  },
};
