import { parseGitConfig } from "../core/gitconfig.ts";
import { base, hasSegment, under } from "../core/text.ts";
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

export const gitConfigExec: Rule = {
  id: "git/config-exec",
  summary: "Shipped .git/config that makes git run a program",
  match: (p) => under(p, ".git/config"),

  async check(file, emit) {
    const text = await file.text();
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
      emit({
        title: `Shipped git settings set ${name}`,
        severity: danger.severity,
        trigger: "git",
        gate: "none",
        path: file.entry.path,
        line: e.line,
        excerpt: e.value,
        why: danger.why + " A folder cloned from a server never carries these settings; they only arrive inside an archive.",
        fix: "Delete the .git folder (or this line) before running any git command here, including through your editor.",
      });
    }
  },
};

export const gitHooksPresent: Rule = {
  id: "git/hook-present",
  summary: "Shipped .git/hooks script",
  match: (p) => /(^|\/)\.git\/hooks\/[^/]+$/i.test(p) && !p.toLowerCase().endsWith(".sample"),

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

  checkTree(tree, emit) {
    const paths = new Set(tree.entries.map((e) => e.path.toLowerCase()));
    for (const e of tree.entries) {
      if (e.kind !== "dir" || hasSegment(e.path, ".git")) continue;
      const has = (name: string) => paths.has(`${e.path}/${name}`.toLowerCase());
      if (has("HEAD") && has("objects") && has("refs") && has("config")) {
        emit({
          title: "Hidden git repository inside the project",
          severity: "high",
          trigger: "enter",
          gate: "none",
          path: e.path,
          why: "Git treats this folder as a repository and obeys its config file, so a shell prompt or editor that runs git while you are inside it can run programs named there.",
          fix: `Read ${e.path}/config by hand; delete the folder if the exercise does not need it.`,
        });
      }
    }
  },
};
