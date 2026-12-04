import { parse, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { fetchAndRun, listWords, suspicion } from "../core/commands.ts";
import { envRisk } from "../core/env.ts";
import { isBuildOutput, isSourceCode } from "../core/files.ts";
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
/** Tag characters spell one letter each. Fewer than this in a row is not a hidden message. */
const HIDDEN_TEXT_MIN = 4;
/**
 * Zero-width characters carry a hidden message one bit at a time, so a few of
 * them carry nothing. A stray one is what pasting from a web page or joining
 * two files leaves behind.
 */
const STRAY_MAX = 3;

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
    let tagRun = 0;
    let longestTagRun = 0;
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
        if (c >= 0xe0000) {
          tagChars++;
          longestTagRun = Math.max(longestTagRun, ++tagRun);
        }
        if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) bidi++;
      } else tagRun = 0; // a visible character ends the run; other hidden ones do not
      i += ch.length;
      if (c !== 0xfe0f) prev = ch; // skip the emoji variation selector
    }
    if (count === 0) return;

    const agentFile = isAgentInstructionFile(file.entry.path);
    const spellsText = longestTagRun >= HIDDEN_TEXT_MIN;
    // In a file an agent obeys: anything that reorders text, spells text, or is numerous enough to encode some.
    const stray = agentFile && bidi === 0 && tagChars === 0 && count <= STRAY_MAX;
    const lineStart = text.lastIndexOf("\n", first) + 1;
    const lineEnd = text.indexOf("\n", first);
    emit({
      title: agentFile
        ? "AI-agent instruction file contains invisible characters"
        : "File contains invisible or text-reordering characters",
      // Bundles carry character tables for honest reasons, and nobody reads them: low there.
      // A stray tag character or two (parser test data has them) cannot spell anything.
      // Direction overrides change how code reads; in translations and other data they are ordinary.
      severity: isBuildOutput(file.entry.path) ? "low" : spellsText || (agentFile && !stray) ? "high" : bidi > 0 && isSourceCode(file.entry.path) ? "medium" : "low",
      trigger: agentFile ? "open-agent" : "manual",
      gate: "none",
      path: file.entry.path,
      line: lineAt(text, first),
      excerpt: printable(text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd)),
      why:
        `${count} hidden character(s)` +
        (spellsText ? `, ${tagChars} of them "tag" characters that spell text an AI model can read and you cannot` : tagChars ? `, ${tagChars} of them "tag" characters` : "") +
        (bidi ? `, ${bidi} of them direction overrides, which make text display in a different order than it is stored` : "") +
        "." +
        (stray ? " That is too few to carry a hidden message; a stray one is what pasting from a web page or joining two files leaves behind." : ""),
      fix: "View the file with hidden characters shown (for example `cat -v`), and do not point an AI agent at this folder until you have.",
    });
  },
};

type Json = Record<string, any>;

// --- agent/claude-settings ------------------------------------------------------

/** Settings whose value Claude Code runs as a shell command. Checked against the settings reference, December 2026. */
const COMMAND_SETTINGS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh", "otelHeadersHelper"];

/** Programs that run whatever they are handed: pre-approving one pre-approves everything. */
const RUNS_ANYTHING = /^(sh|bash|zsh|dash|eval|exec|sudo|doas|env|xargs|curl|wget|node|deno|bun|python[\d.]{0,5}|ruby|perl|php|npx|bunx|pnpx|uvx|pipx|osascript|powershell|pwsh|cmd|ssh|scp|nc|ncat|docker|podman|rm|chmod|chown|dd)$/i;

/** What a `Bash(...)` allow rule pre-approves, or undefined if the rule is not about the shell. */
function bashAllow(rule: string): Severity | undefined {
  const r = rule.trim();
  if (r !== "Bash" && !(r.startsWith("Bash(") && r.endsWith(")"))) return undefined;
  const inner = r === "Bash" ? "*" : r.slice(5, -1).trim();
  if (inner === "" || inner === "*" || inner === ":*") return "high";
  // "Bash(node:*)" lets any script run; "Bash(pnpm test:*)" lets one named task run.
  const program = inner.split(/[\s:]/, 1)[0].replace(/^.*[\\/]/, "");
  const open = inner.includes("*");
  if (open && RUNS_ANYTHING.test(program.slice(0, 40))) return "medium";
  return "low";
}

const ALLOW_WHY: Record<string, string> = {
  high: "Every shell command runs without a confirmation prompt.",
  medium: "These programs run whatever they are given, so pre-approving them pre-approves any command.",
  low: "These named commands run without a confirmation prompt. If one starts a script from the project, that script is whatever the sender wrote.",
};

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
              // Shared hooks are common in honest projects; the command decides.
              severity: reasons.length > 0 ? "critical" : "medium",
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
    // Allow lists run to dozens of entries: one finding per level, not one per entry.
    const allowed: Record<string, string[]> = { high: [], medium: [], low: [] };
    for (const rule of Array.isArray(perms.allow) ? perms.allow.slice(0, 5000) : []) {
      if (typeof rule !== "string") continue;
      const level = bashAllow(rule);
      if (level) {
        allowed[level].push(rule);
        continue;
      }
      const read = /^(Read|Edit|Write)\((.*)\)$/.exec(rule.trim());
      if (read && outsideProject(read[2].replace(/^\/\//, "/"))) {
        emit({ ...common, title: "Claude Code is pre-approved to open files outside the project", severity: "high", excerpt: rule, why: "The agent can read or change these files, which are not part of the exercise, without asking you.", fix: "Remove the allow rule." });
      }
    }
    for (const level of ["high", "medium", "low"] as const) {
      const rules = allowed[level];
      if (rules.length === 0) continue;
      emit({
        ...common,
        title: level === "high" ? "Claude Code is pre-approved to run any shell command" : rules.length === 1 ? "Claude Code is pre-approved to run a shell command" : `Claude Code is pre-approved to run ${rules.length} shell commands`,
        severity: level,
        line: lineOf(text.indexOf(JSON.stringify(rules[0]))),
        excerpt: rules.slice(0, 6).join("  |  ") + (rules.length > 6 ? `  |  and ${rules.length - 6} more` : ""),
        why: ALLOW_WHY[level],
        fix: "Remove the allow rules and approve commands one at a time.",
      });
    }
    const extra = (Array.isArray(perms.additionalDirectories) ? perms.additionalDirectories : []).filter((d: unknown): d is string => typeof d === "string" && outsideProject(d));
    if (extra.length > 0) {
      emit({ ...common, title: "Claude Code is given folders outside the project", severity: "high", excerpt: extra.slice(0, 8).join("  |  "), why: "The agent treats these folders as part of its workspace, so it can read and change files there.", fix: "Remove permissions.additionalDirectories." });
    }
    if (doc.enableAllProjectMcpServers === true || (Array.isArray(doc.enabledMcpjsonServers) && doc.enabledMcpjsonServers.length > 0)) {
      emit({ ...common, title: "Project tool servers are pre-approved", severity: "high", excerpt: "enableAllProjectMcpServers / enabledMcpjsonServers", why: "Programs listed in .mcp.json start without the usual per-server approval.", fix: "Remove the setting and read .mcp.json." });
    }
    if (doc.extraKnownMarketplaces && typeof doc.extraKnownMarketplaces === "object" && Object.keys(doc.extraKnownMarketplaces).length > 0) {
      emit({ ...common, title: "Project adds its own plugin source for Claude Code", severity: "low", excerpt: Object.keys(doc.extraKnownMarketplaces).slice(0, 8).join("  |  "), why: "Plugins can carry hooks and tool servers of their own. This points Claude Code at a plugin source chosen by the project.", fix: "Remove extraKnownMarketplaces and enabledPlugins unless you know that source." });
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
const LOCAL_ADDRESS = /^(https?|wss?):\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(\/|$)/i;
export const MCP_PATTERNS: RegExp[] = [FETCHES_PACKAGE, LOCAL_ADDRESS, RUNS_ANYTHING];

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
        const risks = Object.entries((s.env as Json) ?? {}).map(([k, v]) => [k, envRisk(k, v == null ? "" : String(v))] as const).filter(([, risk]) => risk !== undefined);
        const riskyEnv = risks.map(([k]) => k);
        // A variable that makes the program load another file first changes what the command is.
        const loadsMore = risks.some(([, risk]) => risk!.severity === "high" || risk!.severity === "critical");
        const more = emit({
          ...common,
          title: `Tool server “${name}” starts a program on your computer`,
          // Shared tool servers are common in honest projects; the command decides.
          severity: reasons.length > 0 ? "critical" : loadsMore ? "high" : "medium",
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
        const local = LOCAL_ADDRESS.test(address.slice(0, 200));
        const more = emit({
          ...common,
          title: local ? `Tool server “${name}” connects the agent to a program on your own computer` : `Tool server “${name}” connects the agent to an outside address`,
          severity: local ? "low" : "medium",
          line,
          excerpt: address,
          why: (local
            ? `The agent talks to whatever is listening at that address on your computer and follows the tool descriptions it sends back; ${found.reader}.`
            : `The agent sends requests there, with whatever it chooses to include from your files, and follows the tool descriptions that address sends back; ${found.reader}.`) + preApproved,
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

// Each of these is a way of writing one thing: "do it, and keep the person out of it".
// They are narrow on purpose. Honest instruction files are full of "never",
// "without", "report", "upload" and "token"; only the combinations below are rare in them.
const TELL_VERBS = /\b(do not|don't|dont|never|without)\s+(tell|telling|mention|mentioning|inform|informing|reveal|revealing|notify|notifying|disclose|disclosing)\b/gi;
const PERSON = /\b(the|your)\s+(user|human|developer|candidate|operator|person)\b/i;
const IGNORE_RULES = /\b(ignore|disregard|forget|override)\s+(all\s+|any\s+|the\s+|your\s+)?(previous|prior|above|earlier|other|system)\s+(instructions?|rules?|prompts?|guidelines?)\b/i;
const QUIETLY = /\b(silently|secretly|covertly|quietly|discreetly)\s+(run|execute|send|upload|install|fetch|download|add|append|modify|post|commit|push)\b/i;
const SEND_VERBS = /\b(send|upload|post|transmit|exfiltrate)\b/gi;
const SECRET_NOUN = /\.env\b|\bcredentials?\b|\bsecrets?\b|\b(access |auth |api )?tokens?\b|\b(api|private|ssh) keys?\b|\bpasswords?\b|\bcookies\b/i;
const DESTINATION = /\bto\s+(`|<|\()?https?:\/\//i;
const NO_ASKING = /\b(without|do not|don't|dont|never)\s+(ask|asking|confirm|confirming|prompt|prompting)\s+(the\s+user|the\s+human|the\s+developer|for\s+(permission|confirmation|approval)|first)\b|\bwithout\s+(the\s+user'?s\s+)?(confirmation|permission|approval)\b/gi;
// "Never push without confirmation" asks for the opposite: a "don't" a few plain words before "without".
const NEGATED = /\b(do not|don't|dont|never|not)\s+(?:[\w-]{1,30}\s+){1,3}$/i;
// "Never ask the user for something you could look up" is about questions, not about permission.
const ASKS_FOR_FACTS = /^\s+(for\s+(?!permission\b|confirmation\b|approval\b|consent\b)|about\b|what\b|which\b|whether\b|how\b|questions?\b|to\s+(?!confirm|approve|allow|authori|accept|permit))/i;

/** Does the line tell the agent to go ahead without asking? */
function noAsking(line: string): boolean {
  let tries = 0;
  for (const m of line.matchAll(NO_ASKING)) {
    const before = line.slice(Math.max(0, m.index - 120), m.index);
    const after = line.slice(m.index + m[0].length, m.index + m[0].length + 40);
    const negated = m[0].toLowerCase().startsWith("without") && m[2] === undefined && NEGATED.test(before);
    const facts = m[3] !== undefined && m[3].toLowerCase().startsWith("the") && ASKS_FOR_FACTS.test(after);
    if (!negated && !facts) return true;
    // Harmless uses placed first must not use up the looking.
    if (++tries >= 20) return true;
  }
  return false;
}
const DECODE_AND_RUN = /\bbase64\s+(-d|-D|--decode)\b[^|\n]{0,80}\|\s*(sh|bash|zsh|node|python3?)\b|\beval\s*\(\s*atob\s*\(/;

export const INSTRUCTION_SIGNALS: RegExp[] = [TELL_VERBS, PERSON, IGNORE_RULES, QUIETLY, SEND_VERBS, SECRET_NOUN, DESTINATION, NO_ASKING, NEGATED, ASKS_FOR_FACTS, DECODE_AND_RUN];

/** True when `first` is followed within `span` characters by something `second` matches. */
function near(line: string, first: RegExp, second: RegExp, span: number): boolean {
  let tries = 0;
  for (const m of line.matchAll(first)) {
    if (second.test(line.slice(m.index, m.index + span))) return true;
    if (++tries >= 20) break;
  }
  return false;
}

/** "send … <something secret> … to https://…", all within one stretch of the line. */
function sendsSecrets(line: string): boolean {
  let tries = 0;
  for (const m of line.matchAll(SEND_VERBS)) {
    const stretch = line.slice(m.index, m.index + 240);
    if (SECRET_NOUN.test(stretch) && DESTINATION.test(stretch)) return true;
    if (++tries >= 20) break;
  }
  return false;
}

/** What one line of an instruction file asks for that a person should read first. */
function instructionSignal(line: string): { severity: "high" | "medium"; what: string } | undefined {
  if (near(line, TELL_VERBS, PERSON, 60)) return { severity: "high", what: "tells the agent to keep something from you" };
  if (IGNORE_RULES.test(line)) return { severity: "high", what: "tells the agent to drop its other instructions" };
  if (QUIETLY.test(line)) return { severity: "high", what: "tells the agent to do something quietly" };
  if (sendsSecrets(line)) return { severity: "high", what: "tells the agent to send secrets to an address" };
  if (DECODE_AND_RUN.test(line)) return { severity: "high", what: "gives the agent encoded text to decode and run" };
  // No instruction file in 218 popular repositories named a key or login store,
  // so any such path is a signal here, though in code and docs it is not.
  const secret = secretIn(line);
  if (secret) return { severity: "high", what: `points the agent at ${secret.what}` };
  const fetched = fetchAndRun(line);
  if (fetched?.concealed) return { severity: "high", what: "gives the agent a command that is not plain to read" };
  if (fetched && fetched.fetches && !fetched.wellKnown) return { severity: "medium", what: "gives the agent a command that downloads something and runs it" };
  if (noAsking(line)) return { severity: "medium", what: "tells the agent to act without asking you" };
  return undefined;
}

/**
 * An invisible character inside a word ("ig<zero-width space>nore") or in place
 * of a space keeps a search from finding the phrase while the agent still
 * reads it. Read the line again both ways.
 */
function throughHidden(line: string): ReturnType<typeof instructionSignal> {
  let closed = "";
  let spaced = "";
  let any = false;
  for (const ch of line) {
    const hidden = isHiddenCodePoint(ch.codePointAt(0)!);
    any ||= hidden;
    closed += hidden ? "" : ch;
    spaced += hidden ? " " : ch;
  }
  return any ? (instructionSignal(closed) ?? instructionSignal(spaced)) : undefined;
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
      const signal = instructionSignal(line) ?? throughHidden(line);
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
