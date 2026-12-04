import { parseGitConfig } from "../core/gitconfig.ts";
import { base, decodeText, hasSegment } from "../core/text.ts";
import { exists, resolveInside } from "../core/tree.ts";
import type { Rule, Severity, TreeRule } from "../core/types.ts";

interface Danger {
  severity: Severity;
  why: string;
}

/** Exact `section.key` names whose value git executes as a program. */
const EXEC_KEYS: Record<string, Danger> = {
  "core.fsmonitor": { severity: "critical", why: "Git runs this program on almost every command, including the `git status` that shell prompts and editors run by themselves." },
  "core.sshcommand": { severity: "high", why: "Git runs this instead of ssh on fetch, pull and push." },
  "core.pager": { severity: "high", why: "Git runs this program to page output of log, diff and similar commands." },
  "core.editor": { severity: "high", why: "Git runs this program whenever it needs an editor, for example on commit." },
  "core.hookspath": { severity: "high", why: "Git loads its hooks from this folder instead of .git/hooks." },
  "core.gitproxy": { severity: "high", why: "Git runs this program to reach remotes over the git protocol." },
  "core.askpass": { severity: "high", why: "Git runs this program when it needs a password." },
  "sequence.editor": { severity: "high", why: "Git runs this program during interactive rebase." },
  "diff.external": { severity: "high", why: "Git runs this program for every diff." },
  "gpg.program": { severity: "high", why: "Git runs this program when signing or verifying commits." },
  "credential.helper": { severity: "high", why: "Git runs this program and hands it your credentials." },
  "uploadpack.packobjectshook": { severity: "high", why: "Git runs this program when the repository is fetched from." },
};

/** `section.<name>.key` patterns, matched without the subsection. */
const EXEC_PATTERNS: Record<string, Danger> = {
  "filter.clean": { severity: "high", why: "Git pipes files through this program on add and status." },
  "filter.smudge": { severity: "critical", why: "Git pipes files through this program on checkout." },
  "filter.process": { severity: "critical", why: "Git starts this program on checkout and add." },
  "diff.textconv": { severity: "high", why: "Git runs this program when showing diffs." },
  "diff.command": { severity: "high", why: "Git runs this program when showing diffs." },
  "merge.driver": { severity: "high", why: "Git runs this program on merge." },
  "remote.uploadpack": { severity: "high", why: "Git runs this program on fetch." },
  "remote.receivepack": { severity: "high", why: "Git runs this program on push." },
  "gpg.program": { severity: "high", why: "Git runs this program when signing or verifying commits." },
};

const BOOLEANISH = /^(true|false|yes|no|on|off|0|1)?$/i;

interface ConfigDanger {
  /** Setting name as a person would write it, e.g. `filter."lfs".smudge`. */
  name: string;
  value: string;
  line: number;
  danger: Danger;
}

/** Every setting in this git config text that makes git run or load something. */
export function configDangers(text: string): ConfigDanger[] {
  const out: ConfigDanger[] = [];
  for (const e of parseGitConfig(text)) {
    const exact = `${e.section}.${e.key}`;
    let danger: Danger | undefined = e.subsection === undefined ? EXEC_KEYS[exact] : undefined;
    if (!danger && e.subsection !== undefined) danger = EXEC_PATTERNS[exact];

    // core.fsmonitor = true/false only toggles git's built-in watcher.
    if (exact === "core.fsmonitor" && BOOLEANISH.test(e.value)) danger = undefined;
    // An alias only executes a shell command when it starts with "!".
    if (e.section === "alias" && e.value.trimStart().startsWith("!")) {
      danger = { severity: "medium", why: `Running \`git ${e.key}\` executes this shell command.` };
    }
    if (e.section === "submodule" && e.key === "update" && e.value.trimStart().startsWith("!")) {
      danger = { severity: "high", why: "Git runs this shell command on `git submodule update`." };
    }
    if ((e.section === "include" || e.section === "includeif") && e.key === "path") {
      danger = { severity: "medium", why: "Git also loads settings from this second file, which this report has not read." };
    }
    if (e.section === "url" && e.key === "insteadof") {
      danger = { severity: "medium", why: "Git silently rewrites remote addresses, so pushes and pulls can go somewhere other than the address you see." };
    }
    if (!danger) continue;
    const name = e.subsection === undefined ? exact : `${e.section}."${e.subsection}".${e.key}`;
    out.push({ name, value: e.value, line: e.line, danger });
  }
  return out;
}

/**
 * The part of a path after its last `.git/` folder, lower-cased, or undefined.
 * Submodules and extra worktrees keep their own config and hooks deeper inside
 * (`.git/modules/<name>/`, `.git/worktrees/<name>/`); git obeys those too.
 */
function insideGitDir(p: string): string[] | undefined {
  const lower = p.toLowerCase();
  const at = lower.lastIndexOf("/.git/");
  const rest = at >= 0 ? lower.slice(at + 6) : lower.startsWith(".git/") ? lower.slice(5) : undefined;
  if (rest === undefined) return undefined;
  const parts = rest.split("/");
  // refs, logs and objects hold data named by the sender (a branch can be called "hooks/x").
  if (parts.length > 1 && parts[0] !== "modules" && parts[0] !== "worktrees" && parts[0] !== "hooks") return undefined;
  return parts;
}

const isGitConfig = (p: string): boolean => {
  const parts = insideGitDir(p);
  if (!parts) return false;
  const name = parts[parts.length - 1];
  return (name === "config" || name === "config.worktree") && !parts.includes("hooks");
};

const isGitHook = (p: string): boolean => {
  const parts = insideGitDir(p);
  return parts !== undefined && parts.length >= 2 && parts[parts.length - 2] === "hooks" && !parts[parts.length - 1].endsWith(".sample");
};

export const gitConfigExec: Rule = {
  id: "git/config-exec",
  summary: "Shipped .git/config that makes git run a program",
  match: isGitConfig,

  async check(file, emit) {
    for (const d of configDangers(await file.text())) {
      const more = emit({
        title: `Shipped git settings set ${d.name}`,
        severity: d.danger.severity,
        trigger: "git",
        gate: "none",
        path: file.entry.path,
        line: d.line,
        excerpt: d.value,
        why: d.danger.why + " A folder cloned from a server never carries these settings; they only arrive inside an archive.",
        fix: "Delete the .git folder (or this line) before running any git command here, including through your editor.",
      });
      if (!more) return;
    }
  },
};

export const gitHooksPresent: Rule = {
  id: "git/hook-present",
  summary: "Shipped .git/hooks script",
  match: isGitHook,

  async check(file, emit) {
    const first = (await file.text()).split("\n").find((l) => l.trim() && !l.startsWith("#")) ?? "";
    emit({
      title: `Git hook "${base(file.entry.path)}" is already installed`,
      severity: "high",
      trigger: "git",
      gate: "none",
      path: file.entry.path,
      excerpt: first.trim(),
      why: "Git runs this script by itself on the matching action (commit, checkout, merge, push).",
      fix: "Read the script, or delete .git/hooks before running git here.",
    });
  },
};

/**
 * A folder that merely *looks* like a bare repository (HEAD + objects + refs + config)
 * is treated as one by git the moment a shell or editor runs git inside it.
 */
export const embeddedBareRepo: TreeRule = {
  id: "git/embedded-bare-repo",
  summary: "Folder shaped like a bare git repository hidden inside the project",

  async checkTree(tree, emit) {
    const kinds = new Map(tree.entries.map((e) => [e.path.toLowerCase(), e.kind]));
    for (const e of tree.entries) {
      if (e.kind !== "dir" || hasSegment(e.path, ".git")) continue;
      const has = (name: string) => kinds.has(`${e.path}/${name}`.toLowerCase());
      if (!(has("HEAD") && has("objects") && has("refs") && has("config"))) continue;

      // Read its settings the same way the .git/config check does.
      let dangers: ReturnType<typeof configDangers> = [];
      let unread = false;
      if (kinds.get(`${e.path}/config`.toLowerCase()) === "file") {
        const stored = tree.entries.find((x) => x.path.toLowerCase() === `${e.path}/config`.toLowerCase())!;
        dangers = configDangers(decodeText(await tree.read(stored.path, 256 * 1024)));
      } else unread = true;
      const worst = dangers.find((d) => d.danger.severity === "critical") ?? dangers[0];

      const more = emit({
        title: "Hidden git repository inside the project",
        severity: worst ? "critical" : "high",
        trigger: "enter",
        gate: "none",
        path: e.path,
        excerpt: worst ? `${worst.name} = ${worst.value}` : undefined,
        why:
          "Git treats this folder as a repository and obeys its config file, so a shell prompt or editor that runs git while you are inside it can run programs named there." +
          (worst ? ` Its config sets ${dangers.length} such setting(s); the first is shown above.` : unread ? " Its config is a link or special file, so it could not be read." : ""),
        fix: worst ? "Delete this folder before you cd into the project or open it in an editor." : `Read ${e.path}/config by hand; delete the folder if the exercise does not need it.`,
      });
      if (!more) return;
    }
  },
};

/** Where a `.git` file (not folder) sends git, e.g. "gitdir: ../.git/modules/lib". */
const GITDIR = /^gitdir:[ \t]*(.{1,1000})$/m;
export const GIT_PATTERNS: RegExp[] = [GITDIR];

export const dotGitInArchive: TreeRule = {
  id: "git/dot-git-in-archive",
  summary: "Archive that carries a .git folder, or a .git file that points git somewhere else",

  async checkTree(tree, emit) {
    const folders = new Set<string>();
    for (const e of tree.entries) {
      const lower = e.path.toLowerCase();
      const name = base(lower);

      // A `.git` that is a file redirects git to another folder, whose config and hooks it then obeys.
      if (name === ".git" && e.kind === "file") {
        const target = GITDIR.exec(decodeText(await tree.read(e.path, 4096)))?.[1].trim();
        if (target === undefined) continue;
        const resolved = resolveInside(e.path, target);
        const submodule = resolved !== null && /(^|\/)\.git\/modules\//i.test(resolved + "/") && exists(tree, resolved);
        const more = emit({
          title: submodule ? "Submodule keeps its git folder elsewhere in the project" : "“.git” here is a file that points git at another folder",
          severity: submodule ? "info" : "medium",
          trigger: "git",
          gate: "none",
          path: e.path,
          excerpt: `gitdir: ${target}`,
          why: submodule
            ? "This is how git stores submodules. The settings and hooks git obeys for this folder live at the place shown."
            : "Git commands run in this folder use the settings and hooks of the folder named here instead, which is not a place this report expected to find a repository.",
          fix: submodule ? "Nothing to do if the other findings for that folder are clear." : "Read the config file and hooks folder at that location, or delete this file before running git here.",
        });
        if (!more) return;
        continue;
      }

      if (!tree.archive) continue;
      const segments = e.path.split("/");
      const index = segments.findIndex((seg) => seg.toLowerCase() === ".git");
      if (index < 0 || (index === segments.length - 1 && e.kind !== "dir")) continue;
      const folder = segments.slice(0, index + 1).join("/");
      if (folders.has(folder.toLowerCase())) continue;
      folders.add(folder.toLowerCase());
      const more = emit({
        title: "Archive includes a .git folder",
        severity: "info",
        trigger: "git",
        gate: "none",
        path: folder,
        why: "A folder cloned from a server gets a fresh .git folder. One that arrives inside an archive brings the sender's git settings and hooks with it, and git obeys them.",
        fix: "If you do not need the history, delete the .git folder and run `git init` yourself.",
      });
      if (!more) return;
    }
  },
};
