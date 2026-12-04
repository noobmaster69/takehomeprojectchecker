// Shared judgement about command lines found in configuration files.
// Everything here is linear-time on purpose (safety rule S6): regular
// expressions have no nested or overlapping repeats, and anything that needs
// "X ... then Y" is done as two passes instead of one backtracking pattern.
import { SEVERITIES } from "./types.ts";
import type { Severity } from "./types.ts";

/** Longest command the patterns below are run against. */
export const MAX_COMMAND = 4000;

export const worst = (a: Severity, b: Severity): Severity => (SEVERITIES.indexOf(a) >= SEVERITIES.indexOf(b) ? a : b);

/**
 * Every way a config file can spell commands: a string, an argument array, or
 * an object of named commands (each a string or an argument array).
 */
export function commandsOf(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return value.trim() === "" ? [] : [value];
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every((v) => typeof v === "string")) return [value.join(" ")];
    return depth < 2 ? value.flatMap((v) => commandsOf(v, depth + 1)) : [];
  }
  if (value && typeof value === "object" && depth < 2) {
    return Object.values(value).flatMap((v) => commandsOf(v, depth + 1));
  }
  return [];
}

const SCRIPT_EXT = /\.(c?js|mjs|sh|py)\b/g;
const isSegmentChar = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;

/**
 * True when the command names a script inside a dot-folder, e.g. `node .cache/setup.js`.
 * Written as a scan, not a pattern: the obvious pattern backtracks quadratically
 * on input like ".a/.a/.a/..." and a 250 kB install script would stall the checker.
 */
export function runsHiddenFile(cmd: string, ownFolders: readonly string[] = []): boolean {
  for (const tok of cmd.split(/[\s"']+/)) {
    let last = -1;
    for (const m of tok.matchAll(SCRIPT_EXT)) last = m.index;
    for (let i = tok.indexOf("."); i >= 0 && i < last; i = tok.indexOf(".", i + 1)) {
      if (i > 0 && tok[i - 1] !== "/" && tok[i - 1] !== "=") continue;
      let j = i + 1;
      while (j < tok.length && isSegmentChar(tok.charCodeAt(j))) j++;
      if (j > i + 1 && tok[j] === "/" && j + 1 < last && !ownFolders.includes(tok.slice(i, j).toLowerCase())) return true;
    }
  }
  return false;
}

/** Things that have no business in a command that runs by itself. */
export const SUSPICIOUS: [RegExp, string][] = [
  [/\b(curl|wget|Invoke-WebRequest|iwr)\b/i, "downloads something"],
  [/\b(node|bun|deno)\s+(-e|--eval|-p|--print)\b/, "runs inline JavaScript"],
  [/\bpython3?\s+-c\b/, "runs inline Python"],
  // One pipe, not "||", and the interpreter itself, not "node-gyp".
  [/(?:^|[^|])\|\s*(sh|bash|zsh|node|python[\d.]{0,6})(?![-\w])/, "pipes text into an interpreter"],
  [/\b(base64|atob|eval|fromCharCode)\b/, "decodes or evaluates hidden text"],
  [/\b(powershell|pwsh|cmd(\.exe)?\s+\/c|osascript)\b/i, "starts a system shell"],
  [/\bnohup\b|&\s*$|\bdisown\b|\bstart\s+\/b\b/i, "keeps running in the background"],
];

/**
 * `node -e "try{require('./postinstall')}catch(e){}"`: the long-standing way to
 * run a local script only if it exists (core-js and many others ship it). It is
 * no more hidden than `node ./postinstall`, so it is read as that.
 */
const GUARDED_REQUIRE =
  /\bnode\s+(?:-e|--eval)\s+(["'])\s*try\s*\{\s*require\(\s*(["'])(\.{1,2}\/[\w./-]{1,100})\2\s*\);?\s*\}\s*catch\s*(?:\(\s*\w{0,10}\s*\))?\s*\{\s*\}\s*\1/;

/**
 * Plain-word reasons this command deserves suspicion. Empty when there are none.
 * `ownFolders` are dot-folders where the tool that runs the command expects its
 * scripts to live (".claude" for a Claude hook), so a script there is no sign.
 */
export function suspicion(cmd: string, ownFolders: readonly string[] = []): string[] {
  const s = (cmd.length > MAX_COMMAND ? cmd.slice(0, MAX_COMMAND) : cmd).replace(GUARDED_REQUIRE, "node $3");
  const out = SUSPICIOUS.filter(([c]) => c.test(s)).map(([, label]) => label);
  if (runsHiddenFile(s, ownFolders)) out.push("runs a file from a hidden folder");
  if (cmd.length > MAX_COMMAND) out.push("is far too long to read at a glance");
  return out;
}

/** "a, b and c" */
export function listWords(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

// --- downloads piped into an interpreter -------------------------------------

const DOWNLOADER = /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/gi;
const PIPE_INTO =
  /\|\s*(?:sudo\s+(?:-[A-Za-z]+\s+)?)?(sh|bash|zsh|dash|ksh|fish|node|python[23]?|perl|ruby|php|iex|invoke-expression)\b/gi;
const SUBSTITUTED = /(\$\(|<\(|`)\s*(curl|wget)\b/gi;
const INTERPRETER = /\b(sh|bash|zsh|dash|ksh|eval|source|node|python[23]?|perl|ruby|iex)\b/i;
const PS_EVAL = /\b(iex|invoke-expression)\b/i;
const PS_FETCH = /\b(downloadstring|downloadfile|downloaddata|iwr|irm|invoke-webrequest|invoke-restmethod|net\.webclient)\b/i;
const PS_NAME = /\b(powershell|pwsh)(\.exe)?\b/i;
const PS_FLAG = /\s-(e[a-z]{0,13})\s+["']?[A-Za-z0-9+/=]{20}/i;
const OSASCRIPT = /\bosascript\s+-e\b/;
const OSASCRIPT_REACH = /\b(do shell script|do script|with administrator privileges|hidden answer|password|keystroke)\b/i;
const OSASCRIPT_NOTIFY = /\bosascript\s+-e\s+["']\s*display notification\b/;
const DASH_E = /\s-e\s/g;
// The target of a Markdown link: "[NVM](https://...)" names a page, it is not part of the command.
const MARKDOWN_LINK = /\]\(https?:\/\/[^\s)]{1,300}\)/g;
const WINDOWS_FETCH_AND_RUN = /\bmshta(\.exe)?\s+["']?(https?:|javascript:|vbscript:)|\bcertutil(\.exe)?\s+-urlcache\b|\bbitsadmin(\.exe)?\s+\/transfer\b/i;
const URL = /https?:\/\/[^\s"'`<>)|\\]+/gi;

export const PIPE_PATTERNS: RegExp[] = [
  DOWNLOADER, PIPE_INTO, SUBSTITUTED, INTERPRETER, PS_EVAL, PS_FETCH, PS_NAME, PS_FLAG, OSASCRIPT, OSASCRIPT_REACH, OSASCRIPT_NOTIFY, DASH_E, MARKDOWN_LINK, WINDOWS_FETCH_AND_RUN, URL, GUARDED_REQUIRE,
];

/**
 * Installers that honest READMEs and Dockerfiles pipe into a shell every day.
 * Exact host, optional path prefix. The host comes from a real URL parse, so
 * `sh.rustup.rs.example.invalid` and `sh.rustup.rs@example.invalid` do not pass.
 */
const KNOWN_INSTALLERS: [host: string, pathPrefix?: string][] = [
  ["sh.rustup.rs"], ["get.docker.com"], ["deb.nodesource.com"], ["rpm.nodesource.com"], ["get.pnpm.io"],
  ["bun.sh", "/install"], ["astral.sh", "/uv/"], ["astral.sh", "/ruff/"], ["install.python-poetry.org"],
  ["get.sdkman.io"], ["deno.land", "/install"], ["deno.land", "/x/install"], ["fnm.vercel.app", "/install"],
  ["get.volta.sh"], ["mise.run"], ["get.helm.sh"], ["get.rvm.io"], ["bootstrap.pypa.io"], ["pyenv.run"],
  ["sh.brew.sh"], ["nixos.org", "/nix/install"], ["get.k3s.io"], ["tailscale.com", "/install.sh"],
  ["raw.githubusercontent.com", "/nvm-sh/nvm/"], ["raw.githubusercontent.com", "/creationix/nvm/"], ["raw.githubusercontent.com", "/Homebrew/install/"],
  ["www.npmjs.com", "/install.sh"],
  ["raw.githubusercontent.com", "/ohmyzsh/ohmyzsh/"], ["raw.githubusercontent.com", "/pyenv/pyenv-installer/"],
  ["raw.githubusercontent.com", "/helm/helm/"], ["raw.githubusercontent.com", "/golangci/golangci-lint/"],
  ["raw.githubusercontent.com", "/rbenv/rbenv-installer/"],
];

function isKnownInstaller(address: string): boolean {
  let u: URL;
  try {
    u = new globalThis.URL(address);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "") return false;
  const host = u.hostname.toLowerCase();
  return KNOWN_INSTALLERS.some(([h, prefix]) => host === h && (prefix === undefined || u.pathname.startsWith(prefix)));
}

export interface PipeHit {
  /** What the line does, in plain words, to finish "This line ...". */
  what: string;
  /** True when every address on the line is a well-known installer. */
  wellKnown: boolean;
  /**
   * True when the line is written so that what it runs cannot be read off it
   * (an encoded command, a system tool used as a downloader, a script that
   * asks for a password). These are graded high wherever they appear.
   */
  concealed: boolean;
  /** True when the line downloads what it runs (false for inline AppleScript and encoded commands). */
  fetches: boolean;
}

/** Does this one line (already cut to a sane length) fetch something and run it? */
export function fetchAndRun(line: string): PipeHit | undefined {
  let what: string | undefined;

  // curl ... | sh      (the downloader must come before the pipe, on this line)
  const downloads = [...line.matchAll(DOWNLOADER)].map((m) => m.index);
  if (downloads.length > 0) {
    for (const m of line.matchAll(PIPE_INTO)) {
      if (downloads[0] < m.index) {
        what = `downloads something and pipes it straight into ${m[1].toLowerCase()}`;
        break;
      }
    }
  }
  // sh -c "$(curl ...)"    bash <(curl ...)
  if (!what) {
    for (const m of line.matchAll(SUBSTITUTED)) {
      if (INTERPRETER.test(line.slice(Math.max(0, m.index - 60), m.index))) {
        what = "downloads something and runs it as a script";
        break;
      }
    }
  }
  if (!what && PS_EVAL.test(line) && PS_FETCH.test(line)) what = "downloads something and runs it in PowerShell";
  if (what) {
    const addresses = [...line.replace(MARKDOWN_LINK, "] ").matchAll(URL)].map((m) => m[0]);
    return { what, wellKnown: addresses.length > 0 && addresses.every(isKnownInstaller), concealed: false, fetches: true };
  }

  if (PS_NAME.test(line)) {
    const flag = PS_FLAG.exec(line)?.[1].toLowerCase();
    // PowerShell accepts any prefix of -EncodedCommand; -ex... is -ExecutionPolicy.
    if (flag && "encodedcommand".startsWith(flag)) return { what: "runs a PowerShell command that is encoded so it cannot be read", wellKnown: false, concealed: true, fetches: false };
  }
  if (WINDOWS_FETCH_AND_RUN.test(line)) return { what: "uses a Windows system tool to download and run something", wellKnown: false, concealed: true, fetches: true };
  if (OSASCRIPT.test(line)) {
    // Honest scripts use one-line AppleScript for notifications and window
    // focus. Asking for a password or running a shell from it is another matter.
    if (OSASCRIPT_REACH.test(line)) {
      return { what: "runs inline AppleScript that asks for a password, types keys or runs shell commands", wellKnown: false, concealed: true, fetches: false };
    }
    // A desktop notification is the everyday use and does nothing else
    // (as long as it is the only script on the line).
    if (OSASCRIPT_NOTIFY.test(line) && [...line.matchAll(DASH_E)].length === 1) return undefined;
    return { what: "runs inline AppleScript, which can drive other apps on your Mac", wellKnown: false, concealed: false, fetches: false };
  }
  return undefined;
}
