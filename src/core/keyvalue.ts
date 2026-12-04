// Readers for the small "key = value" formats package managers use.
// All are single passes over the lines: nothing here backtracks.

export interface KeyValue {
  /** Section header in force, lower-cased ("" before the first one). */
  section: string;
  key: string;
  value: string;
  line: number;
}

const unquote = (v: string): string =>
  v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'"))) ? v.slice(1, -1) : v;

/**
 * ini-style files: `.npmrc`, `pip.conf`. `key = value`, `[section]`, comments
 * starting with `#` or `;`. Keys keep their spelling apart from being trimmed.
 */
export function parseIni(text: string): KeyValue[] {
  const out: KeyValue[] = [];
  let section = "";
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "" || line[0] === "#" || line[0] === ";") continue;
    if (line[0] === "[" && line.endsWith("]")) {
      section = line.slice(1, -1).trim().toLowerCase();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) out.push({ section, key: line, value: "true", line: i + 1 });
    else out.push({ section, key: line.slice(0, eq).trim(), value: unquote(line.slice(eq + 1).trim()), line: i + 1 });
  }
  return out;
}

const isBlank = (c: string): boolean => c === " " || c === "\t" || c === "\f";

/**
 * Java `.properties`, read the way `java.util.Properties.load` reads it: `=`,
 * `:` or blank as separator, backslash escapes in keys and values (including
 * `\uXXXX`), and a trailing backslash joining the next line. A scanner that
 * only looks for the literal text `distributionUrl=` is trivially bypassed by
 * writing one letter of the key as an escape.
 */
export function parseProperties(text: string): KeyValue[] {
  const out: KeyValue[] = [];
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    let line = lines[i].replace(/^[ \t\f]+/, "");
    if (line === "" || line[0] === "#" || line[0] === "!") continue;
    // Join continuation lines; the pieces are collected and joined once.
    if (oddTrailingBackslashes(line) && i + 1 < lines.length) {
      const parts: string[] = [];
      while (oddTrailingBackslashes(line) && i + 1 < lines.length) {
        parts.push(line.slice(0, -1));
        line = lines[++i].replace(/^[ \t\f]+/, "");
      }
      parts.push(line);
      line = parts.join("");
    }
    // The key ends at the first unescaped separator.
    let k = 0;
    while (k < line.length && line[k] !== "=" && line[k] !== ":" && !isBlank(line[k])) k += line[k] === "\\" ? 2 : 1;
    let v = Math.min(k, line.length);
    while (v < line.length && isBlank(line[v])) v++;
    if (v < line.length && (line[v] === "=" || line[v] === ":")) v++;
    while (v < line.length && isBlank(line[v])) v++;
    out.push({ section: "", key: unescape(line.slice(0, k)), value: unescape(line.slice(v)), line: lineNo });
  }
  return out;
}

function oddTrailingBackslashes(line: string): boolean {
  let n = 0;
  while (n < line.length && line.charCodeAt(line.length - 1 - n) === 92) n++;
  return n % 2 === 1;
}

function unescape(s: string): string {
  if (!s.includes("\\")) return s;
  const parts: string[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "\\" || i + 1 >= s.length) {
      parts.push(s[i]);
      continue;
    }
    const c = s[++i];
    if (c === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 1, i + 5))) {
      parts.push(String.fromCharCode(parseInt(s.slice(i + 1, i + 5), 16)));
      i += 4;
    } else parts.push(c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c === "f" ? "\f" : c);
  }
  return parts.join("");
}

/**
 * `.env` files: `KEY=value`, optional leading `export`, optional quotes,
 * `#` comments. Also good enough for the `export KEY=value` lines of a `.envrc`.
 */
export function parseDotenv(text: string): KeyValue[] {
  const out: KeyValue[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (line === "" || line[0] === "#") continue;
    if (line.startsWith("export ") || line.startsWith("export\t")) line = line.slice(7).trim();
    else if (line.startsWith("set ") || line.startsWith("$env:")) line = line.slice(line[0] === "$" ? 5 : 4).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) continue;
    out.push({ section: "", key, value: unquote(line.slice(eq + 1).trim()), line: i + 1 });
  }
  return out;
}
