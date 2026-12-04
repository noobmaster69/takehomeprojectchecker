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
/** Dot-folders where projects keep their tooling scripts in the open. */
const TOOL_FOLDERS = [".github", ".husky", ".config", ".yarn", ".storybook", ".circleci", ".changeset"];

export function runsHiddenFile(cmd: string, ownFolders: readonly string[] = []): boolean {
  for (const tok of cmd.split(/[\s"']+/)) {
    let last = -1;
    for (const m of tok.matchAll(SCRIPT_EXT)) last = m.index;
    for (let i = tok.indexOf("."); i >= 0 && i < last; i = tok.indexOf(".", i + 1)) {
      if (i > 0 && tok[i - 1] !== "/" && tok[i - 1] !== "=") continue;
      let j = i + 1;
      while (j < tok.length && isSegmentChar(tok.charCodeAt(j))) j++;
      const folder = tok.slice(i, j).toLowerCase();
      if (j > i + 1 && tok[j] === "/" && j + 1 < last && !ownFolders.includes(folder) && !TOOL_FOLDERS.includes(folder)) return true;
    }
  }
  return false;
}

const PIPES_INTO = "pipes text into an interpreter";

/** Things that have no business in a command that runs by itself. */
export const SUSPICIOUS: [RegExp, string][] = [
  [/\b(curl|wget|Invoke-WebRequest|iwr)\b/i, "downloads something"],
  [/\b(node|bun|deno)\s+(-e|--eval|-p|--print)\b/, "runs inline JavaScript"],
  [/\bpython3?\s+-c\b/, "runs inline Python"],
  // One pipe, not "||", and the interpreter itself, not "node-gyp".
  [/(?:^|[^|])\|\s*(sh|bash|zsh|node|python[\d.]{0,6})(?![-\w])/, PIPES_INTO],
  [/\b(base64|atob|eval|fromCharCode)\b/, "decodes or evaluates hidden text"],
  // The program itself, not a folder that carries its name ("cd src/powershell-unix").
  [/(?<![-\w.])(powershell|pwsh|osascript)(\.exe)?(?![-\w./\\])|\bcmd(\.exe)?\s+\/c\b/i, "starts a system shell"],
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
  const out = SUSPICIOUS.filter(([c]) => c.test(s)).map(([, label]) => label).filter((label) => label !== PIPES_INTO || pipedInto(s) !== undefined);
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
// "python3.12" is python; "node-gyp" is not node.
const PIPE_INTO =
  /\|\s*(?:sudo\s+(?:-[A-Za-z]+\s+)?)?(sh|bash|zsh|dash|ksh|fish|node|python[\d.]{0,6}|perl|ruby|php|iex|invoke-expression)(?![-\w])/gi;
// The download must have an argument: "`curl`" on its own is a word in a sentence.
const SUBSTITUTED = /(\$\(|<\(|`)\s*(curl|wget)\s+[^\s`)]/gi;
// Shell substitution is case-sensitive, and "Python" is also a word in a sentence.
const INTERPRETER = /\b(sh|bash|zsh|dash|ksh|eval|source|node|python[23]?|perl|ruby|iex)\b/;
// A line that is a comment in shell, Python, PowerShell, a Dockerfile or JavaScript.
const COMMENT_LINE = /^\s*(#(?!!)|\/\/|REM\s)/;
const PS_EVAL = /\b(iex|invoke-expression)\b/i;
const PS_FETCH = /\b(downloadstring|downloadfile|downloaddata|iwr|irm|invoke-webrequest|invoke-restmethod|net\.webclient)\b/i;
const PS_NAME = /\b(powershell|pwsh)(\.exe)?\b/i;
const PS_FLAG = /\s-(e[a-z]{0,13})\s+["']?[A-Za-z0-9+/=]{20}/i;
const OSASCRIPT = /\bosascript\s+-e\b/;
const OSASCRIPT_REACH = /\b(do shell script|do script|with administrator privileges|hidden answer|password|keystroke)\b/i;
const OSASCRIPT_NOTIFY = /\bosascript\s+-e\s+["']\s*display notification\b/;
const DASH_E = /\s-e\s/g;
const PLACEHOLDER = /\b(curl|wget)\s+(\.\.\.|…|<[\w -]{1,20}>)\s*\|/i;
// The target of a Markdown link: "[NVM](https://...)" names a page, it is not part of the command.
const MARKDOWN_LINK = /\]\(https?:\/\/[^\s)]{1,300}\)/g;
const WINDOWS_FETCH_AND_RUN = /\bmshta(\.exe)?\s+["']?(https?:|javascript:|vbscript:)|\bcertutil(\.exe)?\s+-urlcache\b|\bbitsadmin(\.exe)?\s+\/transfer\b/i;
const URL = /https?:\/\/[^\s"'`<>)|\\]+/gi;
const IP_LITERAL = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]{2,45}\])$/i;

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
/** Options that put the program on the command line, per interpreter. */
const INLINE_FLAGS: Record<string, readonly string[]> = {
  python: ["-c"],
  node: ["-e", "--eval", "-p", "--print", "-pe"],
  perl: ["-e", "-E", "-ne", "-pe", "-lne", "-lpe", "-nle", "-ple", "-ane", "-lane"],
  ruby: ["-e", "-ne", "-pe"],
  php: ["-r"],
};
/** Options that take no value, so the word after them is still the script. Any other option: cannot tell. */
const PLAIN_FLAGS: Record<string, RegExp> = {
  shell: /^[-+][euxlivnfahbmpkt]{1,8}$|^--(login|posix|norc|noprofile|restricted|verbose)$/,
  python: /^-[uBEsSIOqvbdx]{1,6}$/,
  node: /^--(no-warnings|trace-warnings|enable-source-maps|harmony|(no-)?experimental-[\w-]{1,40})$|^--[\w-]{1,40}=/,
  perl: /^-[wlTt]{1,4}$/,
  ruby: /^-[wW]$/,
  php: /^-[qnH]$/,
};
/** Ways an inline program can run the text it is handed. */
const RUNS_INPUT =
  /\b(exec\w{0,12}|eval\w{0,12}|compile|system|popen|subprocess|spawn\w{0,8}|child_process|__import__|importlib|pickle|marshal|runpy|ctypes|Function|vm|instance_eval|class_eval|passthru|shell_exec|proc_open|unserialize|assert|include|require_once)\b|`/;
const SCRIPT_FILE = /^[\w.\/~@-]{1,200}\.(sh|bash|zsh|py|js|mjs|cjs|ts|mts|pl|rb|php)$/;

interface Word {
  text: string;
  closed: boolean;
}

/** The words of a command up to the next unquoted `|`, `;`, `&`, `)` or backtick. */
function words(rest: string): Word[] {
  const out: Word[] = [];
  let text = "";
  let quote = "";
  let started = false;
  for (let i = 0; i < rest.length && out.length < 12; i++) {
    const ch = rest[i];
    if (quote) {
      if (ch === quote) quote = "";
      else text += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (ch === " " || ch === "\t") {
      if (started) out.push({ text, closed: true });
      text = "";
      started = false;
    } else if (ch === "|" || ch === ";" || ch === "&" || ch === ")" || ch === "`") break;
    else {
      text += ch;
      started = true;
    }
  }
  if (started) out.push({ text, closed: quote === "" });
  return out;
}

/**
 * After `... | python3`, is the piped text the program, or only its input?
 * It is the program unless the interpreter was given one another way: a script
 * file to run, or an inline program that is all on this line and has no way of
 * running what it reads (`python3 -c 'import json,sys; ...'`, `python -m json.tool`).
 * Whatever cannot be told is counted as running it.
 */
export function pipedTextRuns(name: string, rest: string): boolean {
  const n = name.toLowerCase();
  if (n === "iex" || n === "invoke-expression") return true;
  const lang = SHELLS.has(n) ? "shell" : n.startsWith("python") ? "python" : n;
  const args = words(rest.slice(0, 600));
  for (let i = 0; i < args.length; i++) {
    const { text, closed } = args[i];
    if (!closed) return true;
    if (INLINE_FLAGS[lang]?.includes(text)) {
      const program = args[i + 1];
      return program === undefined || !program.closed || RUNS_INPUT.test(program.text);
    }
    if (lang === "python" && text === "-m") return args[i + 1]?.text !== "json.tool";
    if (PLAIN_FLAGS[lang]?.test(text)) continue;
    // The first plain word is the script to run, and the piped text is what that script reads.
    // `sh -s`, `sh -c`, `-`, /dev/stdin, an option this does not know: the pipe may be the program.
    return !SCRIPT_FILE.test(text) || text.startsWith("-") || text.includes("/dev/") || text.includes("/proc/");
  }
  return true;
}

/** The interpreter, if any, that gets its program from a pipe at or after `from`. */
function pipedInto(line: string, from = 0): string | undefined {
  for (const m of line.matchAll(PIPE_INTO)) {
    if (m.index >= from && pipedTextRuns(m[1], line.slice(m.index + m[0].length))) return m[1].toLowerCase();
  }
  return undefined;
}

export const PIPE_PATTERNS: RegExp[] = [
  DOWNLOADER, PIPE_INTO, RUNS_INPUT, SCRIPT_FILE, ...Object.values(PLAIN_FLAGS), SUBSTITUTED, INTERPRETER, COMMENT_LINE, IP_LITERAL, PS_EVAL, PS_FETCH, PS_NAME, PS_FLAG, OSASCRIPT, OSASCRIPT_REACH, OSASCRIPT_NOTIFY, DASH_E, PLACEHOLDER, MARKDOWN_LINK, WINDOWS_FETCH_AND_RUN, URL, GUARDED_REQUIRE,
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
  ["getcomposer.org", "/installer"], ["golangci-lint.run", "/install.sh"],
];

/**
 * Places an honest project does not serve its installer from: paste sites,
 * link shorteners, tunnels to someone's laptop, chat attachments.
 */
const THROWAWAY_HOSTS = new Set([
  "pastebin.com", "paste.ee", "hastebin.com", "ghostbin.com", "rentry.co", "termbin.com", "ix.io", "sprunge.us", "0x0.st", "transfer.sh", "file.io", "catbox.moe", "files.catbox.moe", "oshi.at",
  "bit.ly", "tinyurl.com", "t.co", "is.gd", "rb.gy", "cutt.ly", "shorturl.at", "goo.gl",
  "cdn.discordapp.com", "media.discordapp.net", "api.telegram.org", "dl.dropboxusercontent.com", "drive.google.com",
]);
const THROWAWAY_SUFFIXES = [".ngrok.io", ".ngrok-free.app", ".ngrok.app", ".trycloudflare.com", ".serveo.net", ".loca.lt", ".glitch.me", ".repl.co", ".replit.dev", ".workers.dev", ".pages.dev", ".onion"];
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "host.docker.internal"]);

/** Is this address a sign that the sender did not want the download traced to them? */
function isThrowaway(address: string): boolean {
  let u: URL;
  try {
    u = new globalThis.URL(address);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (LOCAL_HOSTS.has(host)) return false;
  if (u.protocol === "http:" || IP_LITERAL.test(host)) return true;
  return THROWAWAY_HOSTS.has(host) || THROWAWAY_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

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

/** Is this line a comment in a script? (In Markdown a leading "#" is a heading, so do not ask this about prose.) */
export const isCommentLine = (line: string): boolean => COMMENT_LINE.test(line);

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
  /** True when it downloads from a paste site, link shortener, tunnel, bare IP address or plain http. */
  throwaway?: boolean;
}

/**
 * `[[ $(curl ...) ]]` compares what was downloaded with something; it does not
 * run it. True when the text before a substitution ends inside a test that is
 * still open, with no new command started since.
 */
function insideTest(before: string): boolean {
  const open = Math.max(before.lastIndexOf("[[ "), before.lastIndexOf("[ "));
  if (open < 0) return false;
  const rest = before.slice(open);
  return !rest.includes("]") && !rest.includes(";") && !rest.includes("&") && !rest.includes("|");
}

/** Does this one line (already cut to a sane length) fetch something and run it? */
export function fetchAndRun(line: string): PipeHit | undefined {
  let what: string | undefined;

  // curl ... | sh      (the downloader must come before the pipe, on this line)
  const download = line.search(DOWNLOADER);
  if (download >= 0) {
    const into = pipedInto(line, download);
    if (into) what = `downloads something and pipes it straight into ${into}`;
  }
  // sh -c "$(curl ...)"    bash <(curl ...)
  if (!what) {
    for (const m of line.matchAll(SUBSTITUTED)) {
      const before = line.slice(Math.max(0, m.index - 60), m.index);
      if (INTERPRETER.test(before) && !insideTest(before)) {
        what = "downloads something and runs it as a script";
        break;
      }
    }
  }
  // The short names (iex, irm, iwr) are also words in keyword lists; a command joins them with a pipe, a bracket or a variable.
  if (!what && PS_EVAL.test(line) && PS_FETCH.test(line) && /[|($]/.test(line)) what = "downloads something and runs it in PowerShell";
  if (what) {
    const addresses = [...line.replace(MARKDOWN_LINK, "] ").matchAll(URL)].map((m) => m[0]);
    // "curl ... | sh" with dots where the address goes names the pattern; it cannot run.
    if (addresses.length === 0 && PLACEHOLDER.test(line)) return undefined;
    return { what, wellKnown: addresses.length > 0 && addresses.every(isKnownInstaller), concealed: false, fetches: true, throwaway: addresses.some(isThrowaway) };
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
