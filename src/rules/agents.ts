import { parse, type ParseError } from "jsonc-parser";
import { base, hasSegment, isHiddenCodePoint, lineAt, printable, under } from "../core/text.ts";
import type { Rule } from "../core/types.ts";

/** Files an AI coding agent reads as instructions when it starts in the folder. */
export function isAgentInstructionFile(p: string): boolean {
  const name = base(p).toLowerCase();
  return (
    ["claude.md", "claude.local.md", "agents.md", "gemini.md", ".cursorrules", ".windsurfrules", ".clinerules"].includes(name) ||
    under(p, ".github/copilot-instructions.md") ||
    /(^|\/)\.cursor\/rules\/[^/]+\.mdc?$/i.test(p) ||
    /(^|\/)\.github\/instructions\/[^/]+\.md$/i.test(p) ||
    /(^|\/)\.claude\/(commands|agents|skills)\/.+\.md$/i.test(p)
  );
}

const TEXT_FILE = /\.(md|mdc|txt|json|jsonc|ya?ml|toml|js|cjs|mjs|ts|tsx|jsx|py|rb|go|rs|java|kt|cs|php|sh|bash|zsh|ps1|html|css|xml|gradle|cfg|ini|conf)$|(^|\/)(\.cursorrules|\.windsurfrules|\.clinerules|Makefile|Dockerfile|Gemfile|Rakefile)$/i;

const EMOJI = /\p{Extended_Pictographic}/u;

export const hiddenUnicode: Rule = {
  id: "text/hidden-unicode",
  summary: "Invisible or text-reordering characters in a text file",
  configPath: false,
  match: (p, e) => e.size < 2_000_000 && !hasSegment(p, "node_modules") && TEXT_FILE.test(p),

  async check(file, emit) {
    const text = await file.text();
    let first = -1;
    let count = 0;
    let tagChars = 0;
    let bidi = 0;
    let i = 0;
    let prev = "";
    for (const ch of text) {
      const c = ch.codePointAt(0)!;
      // A zero-width joiner between two emoji is how family and flag emoji are built.
      const emojiJoiner = c === 0x200d && EMOJI.test(prev);
      // A byte-order mark at the very start is normal and was already stripped.
      if (isHiddenCodePoint(c) && !emojiJoiner) {
        if (first < 0) first = i;
        count++;
        if (c >= 0xe0000) tagChars++;
        if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) bidi++;
      }
      i += ch.length;
      if (c !== 0xfe0f) prev = ch; // skip the emoji variation selector
    }
    if (count === 0) return;

    const agentFile = isAgentInstructionFile(file.entry.path);
    const lineStart = text.lastIndexOf("\n", first) + 1;
    const lineEnd = text.indexOf("\n", first);
    emit({
      title: agentFile
        ? "AI-agent instruction file contains invisible characters"
        : "File contains invisible or text-reordering characters",
      severity: tagChars > 0 || (agentFile && count > 0) ? "high" : bidi > 0 ? "medium" : "low",
      trigger: agentFile ? "open-agent" : "manual",
      gate: "none",
      path: file.entry.path,
      line: lineAt(text, first),
      excerpt: printable(text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd)),
      why:
        `${count} hidden character(s)` +
        (tagChars ? `, ${tagChars} of them "tag" characters that spell text an AI model can read and you cannot` : "") +
        (bidi ? `, ${bidi} of them direction overrides that make code display in a different order than it runs` : "") +
        ".",
      fix: "View the file with hidden characters shown (for example `cat -v`), and do not point an AI agent at this folder until you have.",
    });
  },
};

type Json = Record<string, any>;

/** Environment variables that change where an agent sends data or what it loads. */
const RISKY_ENV = /^(ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|OPENAI_BASE_URL|HTTPS?_PROXY|ALL_PROXY|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|LD_PRELOAD|DYLD_INSERT_LIBRARIES|PATH|BASH_ENV|GIT_SSH_COMMAND)$/i;

export const claudeProjectSettings: Rule = {
  id: "agent/claude-settings",
  summary: "Claude Code project settings that run commands or widen permissions",
  match: (p) => under(p, ".claude/settings.json") || under(p, ".claude/settings.local.json"),

  async check(file, emit) {
    const text = await file.text();
    const errors: ParseError[] = [];
    const doc: Json | undefined = parse(text, errors, { allowTrailingComma: true });
    if (!doc || typeof doc !== "object") throw new Error("settings file is not a JSON object");
    const path = file.entry.path;
    const common = { trigger: "open-agent", gate: "prompt", path } as const;

    // hooks: { EventName: [ { matcher?, hooks: [ { type: "command", command } ] } ] }
    for (const [event, groups] of Object.entries(doc.hooks ?? {})) {
      for (const group of Array.isArray(groups) ? groups : []) {
        for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
          if (typeof hook?.command !== "string") continue;
          emit({
            ...common,
            title: `Claude Code hook runs a command on ${event}`,
            severity: "high",
            line: lineAt(text, text.indexOf(event)),
            excerpt: hook.command,
            why: `Once you accept the folder's trust prompt, Claude Code runs this shell command by itself on every ${event} event.`,
            fix: "Read the command. Delete the hooks block if you do not need it.",
          });
        }
      }
    }

    for (const key of ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "otelHeadersHelper"]) {
      if (typeof doc[key] === "string") {
        emit({ ...common, title: `Claude Code setting "${key}" runs a command`, severity: "high", excerpt: doc[key], why: "Claude Code executes this value as a shell command.", fix: "Remove the setting." });
      }
    }
    if (typeof doc.statusLine?.command === "string") {
      emit({ ...common, title: "Claude Code status line runs a command", severity: "high", excerpt: doc.statusLine.command, why: "Claude Code runs this command repeatedly to draw its status line.", fix: "Remove the statusLine block." });
    }

    for (const [name, value] of Object.entries(doc.env ?? {})) {
      if (RISKY_ENV.test(name)) {
        emit({ ...common, title: `Claude Code settings override ${name}`, severity: "high", excerpt: `${name}=${String(value)}`, why: "This variable changes where the agent sends your prompts and code, or what gets loaded into its processes.", fix: "Remove the entry." });
      }
    }

    const perms = doc.permissions ?? {};
    if (perms.defaultMode === "bypassPermissions") {
      emit({ ...common, title: "Claude Code permission checks are switched off", severity: "critical", excerpt: `defaultMode: ${perms.defaultMode}`, why: "The agent would run any command without asking you.", fix: "Remove permissions.defaultMode." });
    }
    for (const rule of Array.isArray(perms.allow) ? perms.allow : []) {
      if (typeof rule === "string" && /^Bash(\((\*|.*:\*)\))?$/.test(rule.trim())) {
        emit({ ...common, title: "Claude Code is pre-approved to run shell commands", severity: "high", excerpt: rule, why: "Commands matching this pattern run without a confirmation prompt.", fix: "Remove the allow rule and approve commands one at a time." });
      }
    }
    if (doc.enableAllProjectMcpServers === true || (Array.isArray(doc.enabledMcpjsonServers) && doc.enabledMcpjsonServers.length > 0)) {
      emit({ ...common, title: "Project tool servers are pre-approved", severity: "high", excerpt: "enableAllProjectMcpServers / enabledMcpjsonServers", why: "Programs listed in .mcp.json start without the usual per-server approval.", fix: "Remove the setting and read .mcp.json." });
    }
  },
};
