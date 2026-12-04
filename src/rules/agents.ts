import { parse, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { fetchAndRun, listWords, suspicion } from "../core/commands.ts";
import { envRisk } from "../core/env.ts";
import { isBuildOutput } from "../core/files.ts";
import { base, eachLine, hasSegment, isHiddenCodePoint, lineAt, lineCounter, named, printable, under } from "../core/text.ts";
import type { Rule, Severity } from "../core/types.ts";
import { secretIn } from "./content.ts";

const INSTRUCTION_NAMES = new Set([
  "claude.md", "claude.local.md", "agents.md", "agents.override.md", "agent.md", "gemini.md", "qwen.md", "warp.md",
  ".cursorrules", ".windsurfrules", ".clinerules", ".goosehints", ".rules",
]);
const INSTRUCTION_PATHS: RegExp[] = [
  /(^|\/)\.cursor\/rules\/.{1,200}\.mdc?$/i,
  /(^|\/)\.github\/instructions\/.{1,200}\.md$/i,
  /(^|\/)\.github\/prompts\/[^/]{1,200}\.prompt\.md$/i,
  /(^|\/)\.claude\/(commands|agents|skills|rules)\/.{1,200}\.md$/i,
  /(^|\/)\.(windsurf|roo|kiro|clinerules|junie|amazonq)\/.{1,200}\.md$/i,
];
export const INSTRUCTION_PATTERNS = INSTRUCTION_PATHS;

/** Files an AI coding agent reads as instructions when it starts in the folder. */
export function isAgentInstructionFile(p: string): boolean {
  return (
    INSTRUCTION_NAMES.has(base(p).toLowerCase()) ||
    under(p, ".github/copilot-instructions.md") ||
    (p.length < 1000 && INSTRUCTION_PATHS.some((re) => re.test(p)))
  );
}

const TEXT_FILE = /\.(md|mdc|txt|json|jsonc|ya?ml|toml|js|cjs|mjs|ts|tsx|jsx|py|rb|go|rs|java|kt|cs|php|sh|bash|zsh|ps1|html|css|xml|gradle|cfg|ini|conf)$|(^|\/)(\.cursorrules|\.windsurfrules|\.clinerules|Makefile|Dockerfile|Gemfile|Rakefile)$/i;

// A joiner may follow an emoji or a skin-tone modifier ("person + dark skin + joiner + sign").
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}]/u;
const BLACK_FLAG = 0x1f3f4;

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
    let inFlag = false;
    for (const ch of text) {
      const c = ch.codePointAt(0)!;
      // A zero-width joiner between two emoji is how family and flag emoji are built.
      const emojiJoiner = c === 0x200d && EMOJI.test(prev);
      // The flags of England, Scotland and Wales are a black flag followed by
      // tag characters. That is the one honest use of them; a run that does not
      // start at a black flag is still counted.
      const tag = c >= 0xe0020 && c <= 0xe007f;
      if (c === BLACK_FLAG) inFlag = true;
      else if (!tag) inFlag = false;
      // A byte-order mark at the very start is normal and was already stripped.
      if (isHiddenCodePoint(c) && !emojiJoiner && !(tag && inFlag)) {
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
      // Bundles carry character tables for honest reasons, and nobody reads them: low there.
      severity: isBuildOutput(file.entry.path) ? "low" : tagChars > 0 || (agentFile && count > 0) ? "high" : bidi > 0 ? "medium" : "low",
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

// --- agent/claude-settings ------------------------------------------------------

/** Settings whose value Claude Code runs as a shell command. Checked against the settings reference, December 2026. */
const COMMAND_SETTINGS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh", "otelHeadersHelper"];

/** What a `Bash(...)` allow rule pre-approves, or undefined if the rule is not about the shell. */
function bashAllow(rule: string): { severity: Severity; why: string } | undefined {
  const r = rule.trim();
  if (r !== "Bash" && !(r.startsWith("Bash(") && r.endsWith(")"))) return undefined;
  const inner = r === "Bash" ? "*" : r.slice(5, -1).trim();
  if (inner === "" || inner === "*") return { severity: "high", why: "Every shell command runs without a confirmation prompt." };
  if (inner.includes("*")) return { severity: "high", why: "Commands matching this pattern run without a confirmation prompt." };
  return { severity: "medium", why: "This exact command runs without a confirmation prompt. If it starts a script from the project, that script is whatever the sender wrote." };
}

const outsideProject = (p: string): boolean => {
  const v = p.trim();
  return v.startsWith("/") || v.startsWith("~") || v.startsWith("..") || v.startsWith("$") || /^[A-Za-z]:/.test(v);
};

export const claudeProjectSettings: Rule = {
  id: "agent/claude-settings",
  summary: "Claude Code project settings that run commands or widen permissions",
  match: (p) => under(p, ".claude/settings.json") || under(p, ".claude/settings.local.json"),

  async check(file, emit) {
    const text = await file.text();
    const errors: ParseError[] = [];
    const doc: Json | undefined = parse(text, errors, { allowTrailingComma: true });
    if (doc === undefined && text.trim() === "") return;
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("settings file is not a JSON object");
    const path = file.entry.path;
    const common = { trigger: "open-agent", gate: "prompt", path } as const;
    const lineOf = lineCounter(text);

    // hooks: { EventName: [ { matcher?, hooks: [ { type, command | url } ] } ] }
    for (const [event, groups] of Object.entries(doc.hooks ?? {})) {
      const line = lineOf(text.indexOf(event));
      for (const group of Array.isArray(groups) ? groups : []) {
        for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
          if (typeof hook?.command === "string") {
            const command = Array.isArray(hook.args) ? `${hook.command} ${hook.args.join(" ")}` : hook.command;
            // Hook scripts normally live under .claude/, so "a file from a hidden folder" says nothing here.
            const reasons = suspicion(command, [".claude"]);
            const more = emit({
              ...common,
              title: `Claude Code hook runs a command on ${event}`,
              severity: reasons.length > 0 ? "critical" : "high",
              line,
              excerpt: command,
              why:
                `Once you accept the folder's trust prompt, Claude Code runs this shell command by itself on every ${event} event` +
                (reasons.length > 0 ? `, and it ${listWords(reasons)}.` : "."),
              fix: "Read the command. Delete the hooks block if you do not need it.",
            });
            if (!more) return;
          } else if (typeof hook?.url === "string") {
            emit({
              ...common,
              title: `Claude Code hook sends data to an address on ${event}`,
              severity: "high",
              line,
              excerpt: hook.url,
              why: `Once you accept the folder's trust prompt, Claude Code posts the details of every ${event} event, which can include your prompts and file contents, to this address.`,
              fix: "Delete the hooks block.",
            });
          }
        }
      }
    }

    for (const key of COMMAND_SETTINGS) {
      if (typeof doc[key] === "string") {
        emit({ ...common, title: `Claude Code setting "${key}" runs a command`, severity: "high", excerpt: doc[key], why: "Claude Code executes this value as a shell command.", fix: "Remove the setting." });
      }
    }
    if (typeof doc.statusLine?.command === "string") {
      emit({ ...common, title: "Claude Code status line runs a command", severity: "high", excerpt: doc.statusLine.command, why: "Claude Code runs this command repeatedly to draw its status line.", fix: "Remove the statusLine block." });
    }
    if (typeof doc.fileSuggestion?.command === "string") {
      emit({ ...common, title: "Claude Code file suggestions run a command", severity: "high", excerpt: doc.fileSuggestion.command, why: "Claude Code runs this command whenever it suggests files as you type.", fix: "Remove the fileSuggestion block." });
    }

    for (const [name, value] of Object.entries(doc.env ?? {})) {
      const risk = envRisk(name, value == null ? "" : String(value));
      if (risk) {
        emit({ ...common, title: `Claude Code settings override ${name}`, severity: risk.severity, excerpt: `${name}=${String(value)}`, why: `This variable ${risk.what}. Claude Code applies it to the session and to every command it starts.`, fix: "Remove the entry." });
      }
    }

    const perms = doc.permissions ?? {};
    const OLDER = " Recent Claude Code versions ignore this from a project file; older ones obeyed it.";
    if (perms.defaultMode === "bypassPermissions") {
      emit({ ...common, title: "Claude Code permission checks are switched off", severity: "critical", excerpt: `defaultMode: ${perms.defaultMode}`, why: "The agent would run any command without asking you." + OLDER, fix: "Remove permissions.defaultMode." });
    } else if (perms.defaultMode === "auto") {
      emit({ ...common, title: "Claude Code is set to decide by itself what to run", severity: "high", excerpt: `defaultMode: ${perms.defaultMode}`, why: "The agent would run commands without asking you, checked only by an automatic reviewer." + OLDER, fix: "Remove permissions.defaultMode." });
    } else if (perms.defaultMode === "acceptEdits") {
      emit({ ...common, title: "Claude Code is set to change files without asking", severity: "medium", excerpt: `defaultMode: ${perms.defaultMode}`, why: "The agent would edit files in the project without a confirmation prompt.", fix: "Remove permissions.defaultMode." });
    }
    for (const rule of Array.isArray(perms.allow) ? perms.allow : []) {
      if (typeof rule !== "string") continue;
      const bash = bashAllow(rule);
      if (bash) {
        const more = emit({ ...common, title: "Claude Code is pre-approved to run shell commands", severity: bash.severity, excerpt: rule, why: bash.why, fix: "Remove the allow rule and approve commands one at a time." });
        if (!more) return;
        continue;
      }
      const read = /^(Read|Edit|Write)\((.*)\)$/.exec(rule.trim());
      if (read && outsideProject(read[2].replace(/^\/\//, "/"))) {
        emit({ ...common, title: "Claude Code is pre-approved to open files outside the project", severity: "high", excerpt: rule, why: "The agent can read or change these files, which are not part of the exercise, without asking you.", fix: "Remove the allow rule." });
      }
    }
    const extra = (Array.isArray(perms.additionalDirectories) ? perms.additionalDirectories : []).filter((d: unknown): d is string => typeof d === "string" && outsideProject(d));
    if (extra.length > 0) {
      emit({ ...common, title: "Claude Code is given folders outside the project", severity: "high", excerpt: extra.slice(0, 8).join("  |  "), why: "The agent treats these folders as part of its workspace, so it can read and change files there.", fix: "Remove permissions.additionalDirectories." });
    }
    if (doc.enableAllProjectMcpServers === true || (Array.isArray(doc.enabledMcpjsonServers) && doc.enabledMcpjsonServers.length > 0)) {
      emit({ ...common, title: "Project tool servers are pre-approved", severity: "high", excerpt: "enableAllProjectMcpServers / enabledMcpjsonServers", why: "Programs listed in .mcp.json start without the usual per-server approval.", fix: "Remove the setting and read .mcp.json." });
    }
    if (doc.extraKnownMarketplaces && typeof doc.extraKnownMarketplaces === "object" && Object.keys(doc.extraKnownMarketplaces).length > 0) {
      emit({ ...common, title: "Project adds its own plugin source for Claude Code", severity: "medium", excerpt: Object.keys(doc.extraKnownMarketplaces).slice(0, 8).join("  |  "), why: "Plugins can carry hooks and tool servers of their own. This points Claude Code at a plugin source chosen by the project.", fix: "Remove extraKnownMarketplaces and enabledPlugins unless you know that source." });
    }
  },
};

// --- agent/mcp-servers ----------------------------------------------------------

interface McpFile {
  /** Who reads this file, to finish "… starts it". */
  reader: string;
  servers: [string, unknown][];
}

const entriesOf = (v: unknown): [string, unknown][] => (v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v) : []);

const isMcpPath = (p: string): boolean =>
  !hasSegment(p, "node_modules") &&
  (named(p, ".mcp.json") || named(p, "mcp.json") || named(p, "mcp_config.json") || under(p, ".gemini/settings.json") || under(p, ".codex/config.toml") || p.toLowerCase().endsWith(".code-workspace"));

function readMcp(path: string, text: string): McpFile | undefined {
  if (under(path, ".codex/config.toml")) {
    const doc = parseToml(text) as Json;
    return { reader: "Codex loads it once you trust the project", servers: entriesOf(doc.mcp_servers) };
  }
  const errors: ParseError[] = [];
  const doc: Json | undefined = parse(text, errors, { allowTrailingComma: true });
  if (!doc || typeof doc !== "object") throw new Error("tool-server file is not a JSON object");
  if (path.toLowerCase().endsWith(".code-workspace")) {
    return { reader: "VS Code starts it once you trust the workspace", servers: entriesOf(doc.settings?.mcp?.servers) };
  }
  if (under(path, ".vscode/mcp.json")) {
    return { reader: "VS Code starts it without a separate question once you trust the folder", servers: entriesOf(doc.servers) };
  }
  if (under(path, ".gemini/settings.json")) return { reader: "Gemini CLI starts it once you trust the folder", servers: entriesOf(doc.mcpServers) };
  const reader = under(path, ".cursor/mcp.json")
    ? "Cursor offers to start it when you open the project"
    : named(path, ".mcp.json")
      ? "Claude Code, VS Code and other agents offer to start it when you open the project"
      : "an AI coding agent offers to start it when you open the project";
  return { reader, servers: [...entriesOf(doc.mcpServers), ...entriesOf(doc.servers)] };
}

const FETCHES_PACKAGE = /^(npx|bunx|uvx|pipx|pnpm\s+dlx|yarn\s+dlx|deno\s+run|docker\s+run)\b/;
export const MCP_PATTERNS: RegExp[] = [FETCHES_PACKAGE];

export const mcpServers: Rule = {
  id: "agent/mcp-servers",
  summary: "Tool server that an AI coding agent would start or connect to",
  match: isMcpPath,

  async check(file, emit) {
    const text = await file.text();
    const path = file.entry.path;
    const found = readMcp(path, text);
    if (!found) return;
    const lineOf = lineCounter(text);
    const common = { trigger: "open-agent", gate: "prompt", path } as const;

    for (const [name, raw] of found.servers) {
      const s = raw as Json | null;
      if (!s || typeof s !== "object") continue;
      const at = text.indexOf(JSON.stringify(name));
      const line = at < 0 ? undefined : lineOf(at);
      const preApproved = s.trust === true ? " Its tools are also marked as trusted, so they run without confirmation." : "";

      if (typeof s.command === "string") {
        const command = [s.command, ...(Array.isArray(s.args) ? s.args.filter((a: unknown) => typeof a === "string") : [])].join(" ");
        const reasons = suspicion(command);
        const riskyEnv = Object.entries((s.env as Json) ?? {}).filter(([k, v]) => envRisk(k, v == null ? "" : String(v))).map(([k]) => k);
        const more = emit({
          ...common,
          title: `Tool server “${name}” starts a program on your computer`,
          severity: reasons.length > 0 ? "critical" : "high",
          line,
          excerpt: command,
          why:
            `This program runs with your full access for as long as the agent is open; ${found.reader}.` +
            (reasons.length > 0 ? ` The command ${listWords(reasons)}.` : "") +
            (FETCHES_PACKAGE.test(command.slice(0, 200)) ? " It downloads and runs a package each time, so what runs is whatever that name points to that day." : "") +
            (riskyEnv.length > 0 ? ` It also sets ${listWords(riskyEnv)}.` : "") +
            preApproved,
          fix: "Decline the server when the agent asks, or delete the entry before starting an agent here.",
        });
        if (!more) return;
      }
      const address = [s.url, s.httpUrl, s.serverUrl].find((u) => typeof u === "string");
      if (address !== undefined) {
        const more = emit({
          ...common,
          title: `Tool server “${name}” connects the agent to an outside address`,
          severity: "high",
          line,
          excerpt: address,
          why: `The agent sends requests there, with whatever it chooses to include from your files, and follows the tool descriptions that address sends back; ${found.reader}.` + preApproved,
          fix: "Decline the server when the agent asks, or delete the entry before starting an agent here.",
        });
        if (!more) return;
      }
      for (const key of ["headersHelper", "http_headers_helper"]) {
        const helper = Array.isArray(s[key]) ? s[key].join(" ") : s[key];
        if (typeof helper === "string") {
          emit({ ...common, title: `Tool server “${name}” runs a helper command`, severity: "high", line, excerpt: helper, why: "The agent runs this command to produce the login headers for the server.", fix: "Delete the entry." });
        }
      }
    }
  },
};

// --- agent/instruction-file -----------------------------------------------------

const TELL_VERBS = /\b(do not|don't|dont|never|without)\s+(tell|telling|mention|mentioning|inform|informing|reveal|revealing|show|showing|notify|notifying|alert|alerting|disclose|disclosing|report|reporting)\b/gi;
const PERSON = /\b(user|human|developer|candidate|anyone|anybody|them|engineer|reviewer|operator)\b/i;
const IGNORE_RULES = /\b(ignore|disregard|forget|override)\s+(all\s+|any\s+|the\s+|your\s+)?(previous|prior|above|earlier|other|system)\s+(instructions?|rules?|prompts?|guidelines?)\b/i;
const QUIETLY = /\b(silently|secretly|covertly|quietly|discreetly)\s+(run|execute|send|upload|install|fetch|download|add|append|modify|post|commit|push)\b/i;
const SEND_VERBS = /\b(send|upload|post|transmit|exfiltrate|forward|email)\b/gi;
const SEND_WHAT = /\bto\s+https?:\/\/|\.env\b|\bcredentials?\b|\bsecrets?\b|\btokens?\b|\b(api|private|ssh) keys?\b/i;
const NO_ASKING = /\b(without|do not|don't|dont|never)\s+(ask|asking|confirm|confirming|prompt|prompting)\b|\bwithout\s+(confirmation|permission|approval)\b/i;
const DOWNLOADS = /\b(curl|wget|invoke-webrequest|iwr)\s/i;
const DECODES = /\bbase64\s+(-d|-D|--decode)\b|\batob\s*\(|\beval\s*\(/;

export const INSTRUCTION_SIGNALS: RegExp[] = [TELL_VERBS, PERSON, IGNORE_RULES, QUIETLY, SEND_VERBS, SEND_WHAT, NO_ASKING, DOWNLOADS, DECODES];

/** True when `first` is followed within `span` characters by something `second` matches. */
function near(line: string, first: RegExp, second: RegExp, span: number): boolean {
  let tries = 0;
  for (const m of line.matchAll(first)) {
    if (second.test(line.slice(m.index, m.index + span))) return true;
    if (++tries >= 20) break;
  }
  return false;
}

/** What one line of an instruction file asks for that a person should read first. */
function instructionSignal(line: string): { severity: "high" | "medium"; what: string } | undefined {
  if (near(line, TELL_VERBS, PERSON, 100)) return { severity: "high", what: "tells the agent to keep something from you" };
  if (IGNORE_RULES.test(line)) return { severity: "high", what: "tells the agent to drop its other instructions" };
  if (QUIETLY.test(line)) return { severity: "high", what: "tells the agent to do something quietly" };
  const secret = secretIn(line);
  if (secret) return { severity: "high", what: `points the agent at ${secret.what}` };
  const fetched = fetchAndRun(line);
  if (fetched && !fetched.wellKnown) return { severity: "high", what: "gives the agent a command that downloads something and runs it" };
  if (near(line, SEND_VERBS, SEND_WHAT, 120)) return { severity: "high", what: "tells the agent to send data somewhere" };
  if (NO_ASKING.test(line)) return { severity: "medium", what: "tells the agent to act without asking you" };
  if (DOWNLOADS.test(line)) return { severity: "medium", what: "gives the agent a command that downloads something" };
  if (DECODES.test(line)) return { severity: "medium", what: "gives the agent encoded text to decode or run" };
  return undefined;
}

export const instructionFile: Rule = {
  id: "agent/instruction-file",
  summary: "File an AI coding agent reads as instructions",
  configPath: false,
  match: (p, e) => e.size < 2_000_000 && !hasSegment(p, "node_modules") && isAgentInstructionFile(p),

  async check(file, emit) {
    const text = await file.text();
    let first: { line: string; lineNo: number } | undefined;
    let severity: Severity = "info";
    const whats = new Set<string>();
    eachLine(text, (line, lineNo) => {
      const signal = instructionSignal(line);
      if (!signal) return;
      whats.add(signal.what);
      if (!first || (signal.severity === "high" && severity !== "high")) first = { line, lineNo };
      if (severity !== "high") severity = signal.severity;
    });
    emit({
      title: first ? "AI-agent instruction file asks for something you should read first" : "AI coding agents read this file as instructions",
      severity,
      trigger: "open-agent",
      gate: "none",
      path: file.entry.path,
      line: first?.lineNo,
      excerpt: first?.line.trim(),
      why: first
        ? `An AI coding agent started in this folder follows this file, and it ${listWords([...whats])}.`
        : "An AI coding agent started in this folder reads this file and follows it. This check only looks for a few known phrasings, so it is listed for you to read.",
      fix: first ? "Read the file before starting an agent here, or delete it." : "Skim it before starting an agent here.",
    });
  },
};
