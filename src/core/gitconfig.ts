export interface GitConfigEntry {
  /** Lower-cased section name, e.g. "core", "filter". */
  section: string;
  /** Subsection exactly as written, e.g. "lfs" in [filter "lfs"]. */
  subsection?: string;
  /** Lower-cased key. */
  key: string;
  value: string;
  line: number;
}

/**
 * Minimal reader for git's config format. We parse it ourselves because
 * running `git config` inside a hostile folder is exactly what we must not do.
 */
export function parseGitConfig(text: string): GitConfigEntry[] {
  const out: GitConfigEntry[] = [];
  let section = "";
  let subsection: string | undefined;
  const lines = text.split(/\r?\n/);

  const pushPair = (pair: string, lineNo: number): void => {
    const eq = pair.indexOf("=");
    const key = (eq < 0 ? pair : pair.slice(0, eq)).trim().toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(key)) return;
    // A key with no "=" is boolean true.
    const value = eq < 0 ? "true" : unquote(pair.slice(eq + 1).trim());
    out.push({ section, subsection, key, value, line: lineNo });
  };

  for (let i = 0; i < lines.length; i++) {
    let raw = lines[i];
    const lineNo = i + 1;
    // A trailing backslash continues the value on the next line.
    while (raw.endsWith("\\") && i + 1 < lines.length) raw = raw.slice(0, -1) + lines[++i];
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;

    if (line.startsWith("[")) {
      const m = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]\s*(.*)$/.exec(line);
      if (!m) continue;
      const dotted = m[1];
      if (m[2] === undefined && dotted.includes(".")) {
        // Old form: [section.subsection]
        section = dotted.slice(0, dotted.indexOf(".")).toLowerCase();
        subsection = dotted.slice(dotted.indexOf(".") + 1);
      } else {
        section = dotted.toLowerCase();
        subsection = m[2]?.replace(/\\(.)/g, "$1");
      }
      // git allows `[section] key = value` on one line.
      if (m[3] && !m[3].startsWith("#") && !m[3].startsWith(";")) pushPair(m[3], lineNo);
      continue;
    }
    pushPair(line, lineNo);
  }
  return out;
}

/** Strip an unquoted trailing comment, then the quotes and escapes. */
function unquote(v: string): string {
  let out = "";
  let quoted = false;
  for (let i = 0; i < v.length; i++) {
    const ch = v[i];
    if (ch === "\\" && i + 1 < v.length) {
      const next = v[++i];
      out += next === "n" ? "\n" : next === "t" ? "\t" : next;
    } else if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === "#" || ch === ";")) break;
    else out += ch;
  }
  return out.trim();
}
