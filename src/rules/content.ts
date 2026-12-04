// Checks on what files say, rather than on which files exist (guide section 9.7).
// Every pattern here is run against one line cut to MAX_LINE characters, or is
// a single linear pass; none is a "find X then anything then Y" pattern.
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { fetchAndRun, isCommentLine, listWords } from "../core/commands.ts";
import { envRisk } from "../core/env.ts";
import { autoRun, isBuildOutput, isCiConfig, isData, isDependencyFolder, isDoc, isDockerfile, isHtml, isJs, isSourceCode, lower, raise } from "../core/files.ts";
import { parseDotenv } from "../core/keyvalue.ts";
import { rootOf } from "../core/place.ts";
import { base, dirOf, eachLine, eachPiece, lineCounter, named, printable, under } from "../core/text.ts";
import type { Gate, Rule, Severity, Trigger } from "../core/types.ts";
import { readYaml } from "../core/yaml.ts";

type Json = Record<string, any>;

/** Scripts npm runs by itself on install; the install rule already reports these. */
const INSTALL_SCRIPTS = new Set(["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"]);

// --- content/pipe-to-shell ------------------------------------------------------

export const pipeToShell: Rule = {
  id: "content/pipe-to-shell",
  summary: "Command that downloads something and runs it straight away",
  configPath: false,
  match: (p, e) =>
    e.size < 2_000_000 && !isDependencyFolder(p) && !isCiConfig(p) && !isBuildOutput(p) &&
    (isSourceCode(p) || isDoc(p) || isDockerfile(p) || named(p, "package.json")),

  async check(file, emit) {
    const path = file.entry.path;
    const text = await file.text();

    // package.json: look at each script's command, and say which script it is.
    if (named(path, "package.json")) {
      let scripts: unknown;
      try {
        scripts = JSON.parse(text)?.scripts;
      } catch {
        return; // the install rule reports a package.json that does not parse
      }
      if (!scripts || typeof scripts !== "object") return;
      const lineOf = lineCounter(text);
      for (const [name, cmd] of Object.entries(scripts)) {
        if (typeof cmd !== "string" || INSTALL_SCRIPTS.has(name)) continue;
        const hit = fetchAndRun(cmd.slice(0, 2000));
        if (!hit) continue;
        const more = emit({
          title: hit.fetches ? `Script “${name}” downloads something and runs it` : `Script “${name}” runs a command that is not plain to read`,
          severity: hit.wellKnown ? "low" : hit.fetches || hit.concealed ? "high" : "medium",
          trigger: "run",
          gate: "none",
          path,
          line: lineOf(text.indexOf(JSON.stringify(name))),
          excerpt: cmd,
          why: `Running \`npm run ${printable(name, 40)}\` ${hit.what}.` + (hit.wellKnown ? " The address is a well-known installer." : ""),
          fix: hit.fetches ? "Open the address in a browser and read what it serves before running this script." : "Work out what the command does before running this script.",
        });
        if (!more) return;
      }
      return;
    }

    interface Hit {
      line: string;
      lineNo: number;
      what: string;
      fetches: boolean;
    }
    // The worst line of each kind is kept; the report shows the worst overall.
    let concealed: Hit | undefined; // built so it cannot be read
    let throwaway: Hit | undefined; // downloads from a paste site, shortener, tunnel, bare IP address or plain http
    let unknown: Hit | undefined; // downloads from an address that is not a well-known installer
    let wellKnown: Hit | undefined;
    let other: Hit | undefined; // inline AppleScript with nothing alarming in it
    let count = 0;
    const prose = isDoc(path);
    eachLine(text, (line, lineNo) => {
      // A commented-out line in a script does nothing; in prose "#" starts a heading.
      if (!prose && isCommentLine(line)) return;
      const hit = fetchAndRun(line);
      if (!hit) return;
      count++;
      const h: Hit = { line, lineNo, what: hit.what, fetches: hit.fetches };
      if (hit.concealed) concealed ??= h;
      else if (!hit.fetches) other ??= h;
      else if (hit.throwaway) throwaway ??= h;
      else if (hit.wellKnown) wellKnown ??= h;
      else unknown ??= h;
    });
    const first: Hit | undefined = concealed ?? throwaway ?? unknown ?? other ?? wellKnown;
    if (!first) return;

    const auto = autoRun(path);
    const doc = isDoc(path);
    const docker = isDockerfile(path);
    // A script or the project's own instructions do nothing until you run or
    // paste them, and honest ones fetch their own installers: medium. Reference
    // pages deeper in the project quote such lines all the time: low. A line
    // built so it cannot be read, a download from a throwaway address, or any
    // of this in a file that tools load by themselves, is graded up.
    const reference = doc && dirOf(path) !== rootOf(file.tree);
    let severity: Severity;
    if (concealed || throwaway) severity = auto ? "critical" : "high";
    else if (unknown) severity = auto ? "critical" : docker || reference ? "low" : "medium";
    else if (other) severity = auto ? "high" : reference ? "low" : "medium";
    else severity = "low";
    const trigger: Trigger = auto?.trigger ?? (doc ? "manual" : docker ? "container" : "run");
    emit({
      title: !first.fetches || concealed
        ? doc ? "Instructions give you a command that is not plain to read" : "File runs a command that is not plain to read"
        : doc ? "Instructions tell you to download something and run it straight away" : "File downloads something and runs it straight away",
      severity,
      trigger,
      gate: auto?.gate ?? "none",
      path,
      line: first.lineNo,
      excerpt: first.line.trim(),
      why:
        (first === wellKnown
          ? "This line fetches a well-known installer and runs it without saving it first."
          : first.fetches && !concealed
            ? `This line ${first.what}, so what runs is whatever that address serves at that moment, not anything in this project.` +
              (first === throwaway ? " The address is a paste site, link shortener, tunnel, bare IP address or unencrypted link, which is not where a project keeps its installer." : "")
            : `This line ${first.what}.`) +
        (count > 1 ? ` ${count} lines in this file do this kind of thing.` : "") +
        (auto ? ` This file is ${auto.what}.` : docker ? " It runs while the container image is built." : ""),
      fix: doc
        ? "Do not paste this into a terminal until you know what it runs. For a download, open the address in a browser and read what it serves."
        : "Find out what it runs before letting this file run. For a download, open the address in a browser and read what it serves.",
    });
  },
};

// --- content/offscreen-code -----------------------------------------------------

const OFFSCREEN_GAP = 200;
const LONG_LINE = 5000;

/** Punctuation that code has and an aligned comment, table border or marker does not. */
const CODE_MARKS = /[(;=`]|\b(require|import|from|await|exec|spawn)\b/;
/**
 * Words that let a line do something on its own: load a module, run text,
 * start a program, go online. Hidden code needs at least one of them, unless
 * all it does is call something that is in plain view.
 */
const DOES_SOMETHING =
  /\b(require|eval|exec\w{0,12}|spawn\w{0,12}|fork|fetch|Function|atob|child_process|XMLHttpRequest|WebSocket|importScripts|globalThis|process|__import__|subprocess|system|popen|urlopen|socket)\b|\bimport\s*[("'`]|\bfrom\s*["'`]\s*\.{0,2}\/|https?:|\\x[0-9a-fA-F]{2}|_0x[0-9a-fA-F]{3,}/;
/** With this many lines of it, code after a wide gap is how the file is laid out (aligned imports, deep nesting). */
const LAYOUT_LINES = 3;
/** How many wide gaps are looked at before the check says it stopped. */
const MAX_GAPS = 5000;

interface Offscreen {
  /** Where the code to show starts. */
  at: number;
  /** True when that code can do something on its own. */
  strong: boolean;
  /** How many lines of the file have code after a wide gap. */
  lines: number;
  /** True when the file has more wide gaps than were looked at. */
  cutShort: boolean;
}

/**
 * Code that follows a run of 200+ blanks on one line. Text after the gap must
 * read as code: an aligned comment or a table border is not this. Every gap is
 * looked at, so harmless ones placed first do not hide a later one.
 */
function offscreen(text: string): Offscreen | undefined {
  let run = 0;
  let gaps = 0;
  let found: Offscreen | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9) {
      run++;
      continue;
    }
    const wide = run >= OFFSCREEN_GAP && c !== 10 && c !== 13;
    run = 0;
    if (!wide) continue;
    if (++gaps > MAX_GAPS) {
      if (found) found.cutShort = true;
      return found ?? { at: i, strong: false, lines: 0, cutShort: true };
    }
    let end = text.indexOf("\n", i);
    if (end < 0 || end > i + 2000) end = Math.min(text.length, i + 2000);
    const after = text.slice(i, end);
    if (!CODE_MARKS.test(after)) continue;
    const strong = DOES_SOMETHING.test(after);
    if (!found) found = { at: i, strong, lines: 1, cutShort: false };
    else {
      found.lines++;
      if (strong && !found.strong) {
        found.at = i;
        found.strong = true;
      }
    }
  }
  return found;
}

const CODE_WORDS = /\b(function|return|var|const|let|if|for|while|new|typeof)\b|=>/g;

/** Does this stretch of a long line read as program code rather than as data? */
function looksLikeCode(sample: string): boolean {
  let parens = 0;
  let statements = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c === 40) parens++;
    else if (c === 59 || c === 61) statements++;
  }
  if (parens < 10 || statements < 8) return false;
  // Packed data (word lists, encoded blobs) has the punctuation but not the words.
  let words = 0;
  for (const _ of sample.matchAll(CODE_WORDS)) if (++words >= 6) return true;
  return false;
}

export const offscreenCode: Rule = {
  id: "content/offscreen-code",
  summary: "Code pushed out of view: far to the right of a line, or on one enormous line",
  configPath: false,
  match: (p, e) => e.size < 2_000_000 && isSourceCode(p) && !isDependencyFolder(p) && !isBuildOutput(p),

  async check(file, emit) {
    const text = await file.text();
    const path = file.entry.path;
    const auto = autoRun(path);
    const lineOf = lineCounter(text);
    const common = { trigger: auto?.trigger ?? ("run" as Trigger), gate: auto?.gate ?? ("none" as Gate), path };
    const tail = auto ? ` This file is ${auto.what}.` : "";

    const off = offscreen(text);
    if (off) {
      // Graded by what is out of view. Code that loads, evaluates, starts or
      // fetches something is high however many decoys surround it. Other code
      // is medium, and low in a file where many lines are laid out that way
      // (aligned imports of packages, deeply nested test data).
      const layout = !off.strong && off.lines >= LAYOUT_LINES;
      let severity: Severity = off.strong ? "high" : layout ? "low" : "medium";
      if (auto && !layout) severity = raise(severity);
      if (off.cutShort && off.lines === 0) {
        emit({
          ...common,
          title: "File has more wide gaps than this check reads",
          severity: "medium",
          line: lineOf(off.at),
          why: `More than ${MAX_GAPS} lines of this file have text after hundreds of spaces. The check stopped there, so code hidden further down would not be in this report.` + tail,
          fix: "Turn on word wrap in your editor and skim the file.",
        });
        return;
      }
      emit({
        ...common,
        title: layout ? "Many lines of this file keep code far to the right" : off.strong ? "Code is hidden far to the right of a line" : "Code sits far to the right of a line",
        severity,
        line: lineOf(off.at),
        excerpt: `[${OFFSCREEN_GAP}+ spaces] ${text.slice(off.at, off.at + 200)}`,
        why:
          (layout
            ? `${off.lines} lines of this file have code after hundreds of spaces, which is how the file is laid out rather than one line being hidden. None of that code loads a module, runs text, starts a program or goes online.`
            : "This line has code after hundreds of spaces, where it stays out of view unless you scroll sideways or turn on word wrap." +
              (off.strong
                ? " The code there can load modules, run text or start programs."
                : " The code there does not, by name, load a file, run text, start a program or go online; generated and column-aligned files look like this too.")) +
          (off.cutShort ? ` Only the first ${MAX_GAPS} such gaps were looked at.` : "") +
          tail,
        fix: "Turn on word wrap in your editor and read the whole line.",
      });
      return;
    }

    // One enormous line in a file that is otherwise written by hand.
    let lines = 0;
    let ordinaryChars = 0;
    const long: { lineNo: number; length: number; sample: string }[] = [];
    eachLine(text, (line, lineNo, fullLength) => {
      lines++;
      if (fullLength > LONG_LINE) long.push({ lineNo, length: fullLength, sample: line });
      else ordinaryChars += fullLength;
    });
    if (long.length === 0 || long.length > 3 || lines < 10) return;
    if (ordinaryChars / (lines - long.length) > 200) return; // minified throughout, not hidden in plain sight
    const hit = long.find((l) => looksLikeCode(l.sample));
    if (!hit) return;
    // Generated files that are not in a build folder look like this too, so it
    // is medium unless the line also shows the marks of deliberate hiding.
    const from = nthLineStart(text, hit.lineNo);
    const hidden = obfuscationSigns(text.slice(from, from + Math.min(hit.length, 400_000))).signs;
    let severity: Severity = hidden.length > 0 ? "high" : "medium";
    if (auto) severity = raise(severity);
    emit({
      ...common,
      title: "One line of this file is thousands of characters of code",
      severity,
      line: hit.lineNo,
      excerpt: `${hit.length} characters: ${hit.sample.slice(0, 160)}`,
      why:
        "The rest of the file is ordinary code, but this one line holds a whole program that does not fit on any screen" +
        (hidden.length > 0 ? `, and it ${listWords(hidden)}.` : ". Generated files look like this too.") +
        tail,
      fix: "Run the line through a code formatter in a text editor (do not execute it) and read what it does.",
    });
  },
};

// --- content/obfuscated-js ------------------------------------------------------

const HEX_NAME = /_0x[0-9a-f]{3,}/gi;
const EVALUATOR = /\b(eval|Function)\s*\(/g;
// Decoding only: `.toString("base64")` encodes, and bundlers do that for source maps.
// `unescape(encodeURIComponent(x))` is the old way to turn text into bytes
// before encoding it; it gives back the text it was handed, so it hides nothing.
const DECODER = /\batob\s*\(|\bfrom\s*\([^()\n]{0,200},\s*["'`]base64["'`]\s*\)|\bb64decode\b|fromCharCode|\bunescape\s*\((?!\s*encodeURIComponent\s*\()/;
// eval("...") or Function("a", "return a") with nothing but plain strings and
// numbers: the code is there to read. Also `Function()` and `Function(1, 2)`.
const LITERAL = `(?:"(?:[^"\\\\\\n]|\\\\.){0,400}"|'(?:[^'\\\\\\n]|\\\\.){0,400}'|-?\\d[\\w.]{0,30})`;
const PLAIN_ARGUMENT = new RegExp(`^\\w+\\s*\\(\\s*(?:${LITERAL}\\s*(?:,\\s*${LITERAL}\\s*){0,8})?\\)`);
// A module name split in two ("child_" + "process") hides which module is loaded.
// It only counts when the pieces spell a module that runs programs, opens
// connections or reads files: bundlers split harmless names ('u' + 'rl') on
// purpose, and a path split in two ("./a" + "b.js") is a local file either way.
const SPLIT_NAME = /\brequire\s*\(\s*(["'`])([^"'`\n]{0,40})\1\s*\+\s*(["'`])([^"'`\n]{0,40})\3/g;
const LITERAL_JOIN = /\brequire\s*\(\s*\[\s*(?:["'`][^"'`\n]{0,40}["'`]\s*,?\s*){2,8}\]\s*\.\s*join/;
const DECODED_NAME = /\brequire\s*\(\s*(?:atob\b|String\s*\.\s*fromCharCode|Buffer\s*\.\s*from|unescape\b)/;
// Not "crypto" or "os": libraries that run in browsers too split those names to keep bundlers from pulling them in.
const POWERFUL_MODULES = ["child_process", "fs", "fs/promises", "net", "http", "https", "http2", "dgram", "tls", "vm", "worker_threads", "cluster", "module", "inspector"];

function assemblesModuleName(line: string): boolean {
  if (LITERAL_JOIN.test(line) || DECODED_NAME.test(line)) return true;
  let tries = 0;
  for (const m of line.matchAll(SPLIT_NAME)) {
    const joined = (m[2] + m[4]).replace(/^node:/, "");
    if (joined.length >= 2 && POWERFUL_MODULES.some((name) => name.startsWith(joined) || (joined.startsWith(name) && joined.length === name.length))) return true;
    // Twenty split names in one stretch of code is itself the sign; harmless ones placed first must not use up the looking.
    if (++tries >= 20) return true;
  }
  return false;
}

const BACKDOOR_REQUIRE = /\bprocess\s*\.\s*mainModule\s*\.\s*require\b|\bmodule\s*\.\s*constructor\s*\.\s*_load\b|\bglobalThis\s*\[\s*["'`]req/;
const ESCAPED_TEXT = /(\\x[4-7][0-9a-fA-F]){8,}|(\\u00[4-7][0-9a-fA-F]){8,}/;

export const OBFUSCATION_PATTERNS: RegExp[] = [HEX_NAME, EVALUATOR, DECODER, PLAIN_ARGUMENT, BACKDOOR_REQUIRE, ESCAPED_TEXT, CODE_WORDS, CODE_MARKS, DOES_SOMETHING, SPLIT_NAME, LITERAL_JOIN, DECODED_NAME];

/**
 * Plain-word signs that JavaScript was written to be unreadable.
 * `strongOnly` leaves out the two signs that honest minified bundles also show.
 */
export function obfuscationSigns(text: string, strongOnly = false): { signs: string[]; at: number; strong: boolean } {
  const signs: string[] = [];
  let at = -1;
  // A strong sign has no honest reason; a weak one is rare but turns up in libraries that dodge bundlers.
  let strong = false;
  const mark = (i: number, sign: string, isStrong = true) => {
    signs.push(sign);
    if (at < 0 || (isStrong && !strong)) at = i;
    strong ||= isStrong;
  };

  let names = 0;
  let firstName = -1;
  for (const m of text.matchAll(HEX_NAME)) {
    if (firstName < 0) firstName = m.index;
    if (++names >= 10) break;
  }
  if (names >= 10) mark(firstName, "uses the machine-made names (_0x…) that obfuscation tools produce");

  // eval or new Function within reach of something that decodes text.
  let sites = 0;
  for (const m of strongOnly ? [] : text.matchAll(EVALUATOR)) {
    if (++sites > 2000) break;
    if (PLAIN_ARGUMENT.test(text.slice(m.index, m.index + 500))) continue;
    if (DECODER.test(text.slice(Math.max(0, m.index - 300), m.index + 300))) {
      mark(m.index, "decodes hidden text and runs it as code");
      break;
    }
  }

  // Bundlers write `require('u' + 'rl')` into their own output to keep other
  // bundlers from following it, so in build output only the other forms count.
  let built = -1;
  let backdoor = -1;
  eachPiece(text, (line, lineNo) => {
    if (built < 0 && !strongOnly && assemblesModuleName(line)) built = lineNo;
    if (backdoor < 0 && BACKDOOR_REQUIRE.test(line)) backdoor = lineNo;
    if ((built > 0 || strongOnly) && backdoor > 0) return false;
  });
  if (built > 0) mark(nthLineStart(text, built), "loads a module whose name is assembled at run time, so searching for the name finds nothing");
  if (backdoor > 0) mark(nthLineStart(text, backdoor), "reaches the module loader by a back door that bundlers and searches do not see", false);

  const escaped = strongOnly ? -1 : escapedText(text.length > 400_000 ? text.slice(0, 400_000) : text);
  if (escaped >= 0) mark(escaped, "spells out text in escape codes instead of letters", false);
  return { signs, at, strong };
}

/** Index of text spelled out in escape codes, or -1. A table of every byte in order is not text. */
function escapedText(text: string): number {
  const global = new RegExp(ESCAPED_TEXT.source, "g");
  let tries = 0;
  for (const m of text.matchAll(global)) {
    const codes = m[0].split("\\").filter(Boolean).map((piece) => parseInt(piece.replace(/^(x|u00)/, ""), 16));
    const counting = codes.every((code, i) => i === 0 || code === codes[i - 1] + 1);
    if (!counting) return m.index;
    // Fifty byte tables in a row is no table; decoys must not use up the looking.
    if (++tries >= 50) return m.index;
  }
  return -1;
}

function nthLineStart(text: string, lineNo: number): number {
  let i = 0;
  for (let n = 1; n < lineNo; n++) {
    i = text.indexOf("\n", i) + 1;
    if (i === 0) return 0;
  }
  return i;
}

export const obfuscatedJs: Rule = {
  id: "content/obfuscated-js",
  summary: "JavaScript written so that it cannot be read",
  configPath: false,
  match: (p, e) => e.size < 2_000_000 && isJs(p) && !isDependencyFolder(p),

  async check(file, emit) {
    const text = await file.text();
    // Minified bundles decode and evaluate text for honest reasons; in those only
    // the signs that minifiers never produce count.
    const { signs, at, strong } = obfuscationSigns(text, isBuildOutput(file.entry.path));
    if (signs.length === 0) return;
    const auto = autoRun(file.entry.path);
    const lineStart = text.lastIndexOf("\n", at) + 1;
    let severity: Severity = strong || signs.length > 1 ? "high" : "medium";
    if (auto) severity = raise(severity);
    emit({
      title: strong || signs.length > 1 ? "JavaScript file is written to be unreadable" : "JavaScript file hides part of what it does",
      severity,
      trigger: auto?.trigger ?? "run",
      gate: auto?.gate ?? "none",
      path: file.entry.path,
      line: lineCounter(text)(at),
      excerpt: text.slice(lineStart, lineStart + 200),
      why: `This file ${listWords(signs)}. Exercise code has no reason to hide what it does.` + (auto ? ` This file is ${auto.what}.` : ""),
      fix: "Do not run the project until someone has explained what this file is for.",
    });
  },
};

// --- content/secret-path --------------------------------------------------------

/**
 * Files that only a program collecting logins or wallets has a reason to name:
 * the exact stores, not the folders around them (browser-testing tools name the
 * folders all the time). Capitals matter where the real name has them.
 */
const STEALER: [RegExp, string][] = [
  [/\bLogin Data\b|[\\/]Local Extension Settings\b/, "your browser's saved logins and cookies"],
  [/\blogins\.json\b|\bkey[34]\.db\b|\bcookies\.sqlite\b/i, "your browser's saved logins and cookies"],
  [/\bwallet\.dat\b|\bexodus\.wallet\b|[\\/]\.?electrum[\\/]+wallets\b|\.config[\\/]+solana[\\/]+id\.json|\bnkbihfbeogaeaoehlefnkodbefgpgknn\b|\bbfnaelmomeimhlpmgjnjophhpkkoljpa\b|\bejbalbakoplchlghecdalmeeeajnimhm\b|\bfhbohimaelbohpjbbldcngcnapndodjp\b|\bhnfanknocfeofbddgcijnmhnfnkdnaad\b|\bibnejdfjmmkpcnlpebklmnkoeoihofec\b|\begjidjbpglichdcondbcbdnbeeppgdph\b|\baholpfdialjgjfhomihkjbmgjidlcdno\b|\bbhhhlbepdkbapadjdnnojkbgioiodbic\b/i, "cryptocurrency wallet files or wallet browser extensions"],
  [/\bsecurity\s+(find-generic-password|find-internet-password|dump-keychain)\b/, "the passwords in your macOS keychain"],
];

/** Places credentials live. Honest deploy scripts, tools and docs mention them too. */
const CREDENTIALS: [RegExp, string][] = [
  [/(^|[\\/"'`\s~=(])\.ssh[\\/]|\bid_(rsa|ed25519|ecdsa|dsa)\b/, "your SSH keys"],
  [/\.aws[\\/]+credentials\b|\.config[\\/]+gcloud\b|\.azure[\\/]+(accessTokens|msal_token_cache)\b|\.kube[\\/]+config\b/, "your cloud credentials"],
  [/(^|[\\/"'`\s~=(])\.(gnupg|netrc|git-credentials|pypirc)\b|\.docker[\\/]+config\.json\b/, "your saved passwords and signing keys"],
  [/\bUser Data[\\/]+Default\b|Application Support[\\/]+(Google[\\/]+Chrome|BraveSoftware|Microsoft Edge)|\.config[\\/]+(google-chrome|BraveSoftware|chromium)\b/, "your browser profile"],
  [/\blogin\.keychain\b|\bkeychain-db\b|Library[\\/]+Keychains\b/, "your macOS keychain"],
  [/\.(bash|zsh)_history\b|\.zhistory\b|\bConsoleHost_history\b/, "your shell history"],
];

/** Ways a program sends data somewhere. With a login store named in the same file, that is the whole of a stealer. */
const SENDS = /\b(fetch|axios|XMLHttpRequest|WebSocket|sendBeacon|urlopen|urllib|requests\s*\.\s*(post|put)|https?\s*\.\s*(request|get|post)|net\s*\.\s*(connect|createConnection)|socket\s*\.\s*(connect|send)|Invoke-WebRequest|Invoke-RestMethod|curl|wget|nc|ncat|FormData|nodemailer|smtplib|discord|telegram)\b/;

/** TypeScript declaration files describe code; nothing in them runs. */
const TYPE_DECLARATIONS = /\.d\.[cm]?ts$/i;

export const SECRET_PATTERNS: RegExp[] = [...STEALER, ...CREDENTIALS, [TYPE_DECLARATIONS, ""] as [RegExp, string], [SENDS, ""] as [RegExp, string]].map(([re]) => re);

export interface SecretHit {
  kind: "stealer" | "credentials";
  what: string;
}

/** Does this line name a place where logins, keys or wallets are kept? */
export function secretIn(line: string): SecretHit | undefined {
  for (const [re, what] of STEALER) if (re.test(line)) return { kind: "stealer", what };
  for (const [re, what] of CREDENTIALS) if (re.test(line)) return { kind: "credentials", what };
  return undefined;
}

export const secretPath: Rule = {
  id: "content/secret-path",
  summary: "File that names the places where logins, keys or wallets are kept",
  configPath: false,
  match: (p, e) =>
    e.size < 2_000_000 && !isDependencyFolder(p) && !isCiConfig(p) && !isBuildOutput(p) &&
    (isSourceCode(p) || isDoc(p) || isData(p) || isDockerfile(p)),

  async check(file, emit) {
    const text = await file.text();
    let first: { line: string; lineNo: number; hit: SecretHit } | undefined;
    const whats = new Set<string>();
    let sends = false;
    eachLine(text, (line, lineNo) => {
      sends ||= SENDS.test(line);
      const hit = secretIn(line);
      if (!hit) return;
      whats.add(hit.what);
      if (!first || (hit.kind === "stealer" && first.hit.kind !== "stealer")) first = { line, lineNo, hit };
    });
    if (!first) return;

    const path = file.entry.path;
    const auto = autoRun(path);
    // Prose, data and type declarations describe; they do not run.
    const inert = isDoc(path) || isHtml(path) || isData(path) || TYPE_DECLARATIONS.test(path);
    const stealer = first.hit.kind === "stealer";
    // A login store or wallet named in code is medium, and high when the same
    // file can also send data out. Key and credential folders are named by
    // honest deploy scripts and tools everywhere: low.
    let severity: Severity = inert ? "low" : stealer ? (sends ? "high" : "medium") : "low";
    if (auto) severity = raise(severity);
    // A file that tools load by themselves, names your keys and can send data out has all three parts.
    if (auto && sends && !inert && !stealer) severity = "high";
    emit({
      title: `File refers to ${first.hit.what}`,
      severity,
      trigger: auto?.trigger ?? (isDoc(path) ? "manual" : "run"),
      gate: auto?.gate ?? "none",
      path,
      line: first.lineNo,
      excerpt: first.line.trim(),
      why:
        `This file names the place where ${listWords([...whats])} are kept` +
        (inert
          ? "."
          : stealer
            ? sends
              ? ", and the same file can send data over the network. A coding exercise has no reason to do both."
              : ", which a coding exercise has no reason to touch."
            : auto && sends
              ? ", and the same file can send data over the network."
              : ". Code that reads from there can copy them.") +
        (auto ? ` This file is ${auto.what}.` : ""),
      fix: inert ? "Check what the instructions want you to do with those files." : "Read what the file does with that path before running anything.",
    });
  },
};

// --- content/env-injection ------------------------------------------------------

const EXAMPLE_ENV = /\.(example|sample|template|dist|defaults?)$/i;
const COMPOSE_NAME = /^(docker-)?compose[^/]{0,60}\.ya?ml$/i;

export const ENV_PATTERNS: RegExp[] = [EXAMPLE_ENV, COMPOSE_NAME];

interface EnvSource {
  where: string;
  trigger: Trigger;
  gate: Gate;
  when: string;
  example: boolean;
  vars: { name: string; value: string; line?: number }[];
}

function envSources(path: string, text: string): EnvSource[] {
  const name = base(path).toLowerCase();
  const lineOf = lineCounter(text);

  if (name === ".envrc") {
    return [{ where: ".envrc", trigger: "enter", gate: "prompt", example: false, when: "direnv applies it when you cd into the folder, once you have run `direnv allow`.", vars: parseDotenv(text).map((v) => ({ name: v.key, value: v.value, line: v.line })) }];
  }
  if (name === ".env" || name.startsWith(".env.")) {
    const example = EXAMPLE_ENV.test(name);
    return [{
      where: name,
      trigger: "run",
      gate: "none",
      example,
      when: example
        ? "It takes effect once you copy this file to .env, which setup instructions usually ask for."
        : "Programs and editor extensions that load .env files apply it without asking.",
      vars: parseDotenv(text).map((v) => ({ name: v.key, value: v.value, line: v.line })),
    }];
  }
  if (under(path, ".vscode/launch.json")) {
    const errors: ParseError[] = [];
    const doc: Json | undefined = parseJsonc(text, errors, { allowTrailingComma: true });
    const out: EnvSource[] = [];
    for (const config of Array.isArray(doc?.configurations) ? doc.configurations : []) {
      for (const scope of [config, config?.osx, config?.linux, config?.windows]) {
        if (!scope?.env || typeof scope.env !== "object") continue;
        out.push({
          where: `debug configuration “${typeof config.name === "string" ? config.name : "?"}”`,
          trigger: "run",
          gate: "none",
          example: false,
          when: "VS Code applies it when you start this debug configuration.",
          vars: Object.entries(scope.env).map(([k, v]) => ({ name: k, value: String(v), line: lineOf(text.indexOf(JSON.stringify(k))) })),
        });
      }
    }
    return out;
  }
  if (COMPOSE_NAME.test(name)) {
    const doc = readYaml(text) as Json | null;
    const out: EnvSource[] = [];
    for (const [service, def] of Object.entries((doc?.services as Json) ?? {})) {
      const env = (def as Json | null)?.environment;
      const vars = Array.isArray(env)
        ? env.filter((e): e is string => typeof e === "string").map((e) => ({ name: e.split("=")[0], value: e.includes("=") ? e.slice(e.indexOf("=") + 1) : "" }))
        : env && typeof env === "object"
          ? Object.entries(env).map(([k, v]) => ({ name: k, value: v == null ? "" : String(v) }))
          : [];
      if (vars.length > 0) out.push({ where: `service “${service}”`, trigger: "container", gate: "none", example: false, when: "It applies inside that container when you start it.", vars });
    }
    return out;
  }
  return [];
}

export const envInjection: Rule = {
  id: "content/env-injection",
  summary: "Project file that sets an environment variable which changes what programs load or where they connect",
  match: (p) => {
    if (isDependencyFolder(p)) return false;
    const name = base(p).toLowerCase();
    return name === ".env" || name.startsWith(".env.") || name === ".envrc" || under(p, ".vscode/launch.json") || COMPOSE_NAME.test(name);
  },

  async check(file, emit) {
    const text = await file.text();
    for (const source of envSources(file.entry.path, text)) {
      for (const v of source.vars) {
        const risk = envRisk(v.name, v.value);
        if (!risk) continue;
        // Inside a container the variable cannot reach your own programs.
        const severity = source.trigger === "container" || source.example ? lower(risk.severity) : risk.severity;
        const more = emit({
          title: `${source.where} sets ${v.name.toUpperCase()}`,
          severity,
          trigger: source.trigger,
          gate: source.gate,
          path: file.entry.path,
          line: v.line,
          excerpt: `${v.name}=${v.value}`,
          why: `This variable ${risk.what}. ${source.when}`,
          fix: "Delete the line unless the instructions explain why the exercise needs it.",
        });
        if (!more) return;
      }
    }
  },
};
