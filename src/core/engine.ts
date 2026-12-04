import { decodeText } from "./text.ts";
import { SEVERITIES, TRIGGERS } from "./types.ts";
import type { Emit, FileCtx, Finding, Rule, Severity, Tree, TreeRule } from "./types.ts";

/** Config files are small. Anything larger is read only up to this many bytes. */
export const MAX_READ_BYTES = 2 * 1024 * 1024;

/**
 * Longest path any check is shown. No real project has paths this long (macOS
 * stops at 1,024 bytes, Windows by default at 260), and every check does work
 * in proportion to the length of each name, so an archive of enormous names
 * would otherwise buy minutes of work per megabyte.
 */
export const MAX_PATH_CHARS = 1024;

/** A rule that reports more than this many findings stops being recorded (safety rule S5). */
const HARD_CAP_PER_RULE = 2000;

export interface ScanOptions {
  /**
   * How many findings of one rule the report lists. The most severe are kept
   * and one closing finding says how many were left out. Default 25.
   */
  maxPerRule?: number;
}

const rank = (s: Severity): number => SEVERITIES.indexOf(s);

export async function scan(
  whole: Tree,
  rules: Rule[],
  treeRules: TreeRule[] = [],
  options: ScanOptions = {},
): Promise<Finding[]> {
  const findings: Finding[] = [];

  // Entries with over-long paths are set aside and reported, not checked.
  let tree = whole;
  const tooLong = whole.entries.filter((e) => e.path.length > MAX_PATH_CHARS);
  if (tooLong.length > 0) {
    tree = { ...whole, entries: whole.entries.filter((e) => e.path.length <= MAX_PATH_CHARS) };
    findings.push({
      ruleId: "fs/path-too-long",
      title: tooLong.length === 1 ? "One path is too long to check" : `${tooLong.length} paths are too long to check`,
      severity: "high",
      trigger: "unpack",
      gate: "none",
      path: tooLong[0].path.slice(0, 200),
      excerpt: `${tooLong[0].path.length} characters; the limit is ${MAX_PATH_CHARS}`,
      why: "No real project has file paths this long. They were left out of every check in this report, so nothing here says what they contain.",
      fix: "Do not unpack or open this project until you know why it has such paths.",
    });
  }

  const counts = new Map<string, number>();
  /** Findings dropped at the hard cap: how many, and the worst of them. */
  const dropped = new Map<string, Finding & { count: number }>();

  const record = (f: Finding): boolean => {
    const n = counts.get(f.ruleId) ?? 0;
    if (n < HARD_CAP_PER_RULE) {
      counts.set(f.ruleId, n + 1);
      findings.push(f);
      return true;
    }
    const d = dropped.get(f.ruleId);
    if (!d) dropped.set(f.ruleId, { ...f, count: 1 });
    else {
      d.count++;
      if (rank(f.severity) > rank(d.severity)) Object.assign(d, f, { count: d.count });
    }
    return false;
  };

  // Several rules often share one parser, so one bad file fails them all the
  // same way. Say it once per file.
  const failed = new Set<string>();

  for (const entry of tree.entries) {
    if (entry.kind === "dir") continue;
    const matching = rules.filter((r) => r.match(entry.path, entry));
    if (matching.length === 0) continue;
    const isConfigPath = matching.some((r) => r.configPath !== false);

    // A symlink sitting where a config file is expected would let the real
    // content hide under another name. Never follow it: report it instead.
    if (entry.kind !== "file") {
      if (!isConfigPath) continue;
      record({
        ruleId: "fs/special-file-at-config-path",
        title: "Config path is not a regular file",
        severity: "high",
        trigger: "unpack",
        gate: "none",
        path: entry.path,
        excerpt: entry.linkTarget ? `-> ${entry.linkTarget}` : entry.kind,
        why: "A file that tools read automatically is a symlink or special file here, so its real content lives somewhere this scan did not look.",
        fix: "Open the link target by hand in a plain-text viewer before using this folder.",
      });
      continue;
    }

    let bytes: Promise<Uint8Array> | undefined;
    let text: Promise<string> | undefined;
    const file: FileCtx = {
      entry,
      tree,
      bytes: () => (bytes ??= tree.read(entry.path, MAX_READ_BYTES)),
      text: () => (text ??= file.bytes().then(decodeText)),
    };

    for (const rule of matching) {
      const emit: Emit = (f) => record({ ...f, ruleId: rule.id });
      try {
        await rule.check(file, emit);
      } catch (err) {
        // One malformed file must not end the scan, and a file our parser
        // rejects may still be accepted by the real tool. Say so.
        const message = err instanceof Error ? err.message : String(err);
        if (failed.has(`${entry.path}\0${message}`)) continue;
        failed.add(`${entry.path}\0${message}`);
        record({
          ruleId: "engine/rule-error",
          title: `Could not analyse this file (${rule.id})`,
          severity: "medium",
          trigger: "manual",
          gate: "none",
          path: entry.path,
          excerpt: message,
          why: "The checker failed on this file. Files built to confuse parsers are a known trick.",
          fix: "Read this file by hand in a plain-text viewer.",
        });
      }
    }

    // The real tool reads the whole file. If we stopped early, whatever sits
    // past the cut was never looked at: say so rather than report a clean file.
    // The length actually read is used, because a size in an archive header is
    // whatever the sender wrote there.
    if (isConfigPath && bytes) {
      const read = await bytes.then((b) => b.length, () => 0);
      if (read >= MAX_READ_BYTES) {
        record({
          ruleId: "engine/file-too-large",
          title: "Config file is larger than the checker reads",
          severity: "high",
          trigger: "manual",
          gate: "none",
          path: entry.path,
          excerpt: `only the first ${MAX_READ_BYTES / 1024 / 1024} MB were read`,
          why: "Tools read this file by themselves, and it is far larger than such files normally are. Whatever sits past the part that was read is not in this report.",
          fix: "Open the file in a plain-text viewer and look at all of it, especially the end.",
        });
      }
    }
  }

  for (const rule of treeRules) {
    const emit: Emit = (f) => record({ ...f, ruleId: rule.id });
    try {
      await rule.checkTree(tree, emit);
    } catch (err) {
      record({
        ruleId: "engine/rule-error",
        title: `Tree rule failed (${rule.id})`,
        severity: "medium",
        trigger: "manual",
        gate: "none",
        path: "",
        excerpt: err instanceof Error ? err.message : String(err),
        why: "The checker failed while looking at the folder structure.",
        fix: "Treat the result as incomplete.",
      });
    }
  }

  return sort(limit(findings, dropped, options.maxPerRule ?? 25));
}

function sort(findings: Finding[]): Finding[] {
  return findings.sort(
    (a, b) =>
      TRIGGERS.indexOf(a.trigger) - TRIGGERS.indexOf(b.trigger) ||
      rank(b.severity) - rank(a.severity) ||
      a.path.localeCompare(b.path),
  );
}

/**
 * Keep the `max` most severe findings of each rule and add one finding that
 * says how many more there were. A report with thousands of entries hides the
 * few that matter, which is exactly what someone padding an archive would want.
 */
function limit(findings: Finding[], dropped: Map<string, Finding & { count: number }>, max: number): Finding[] {
  const byRule = new Map<string, Finding[]>();
  for (const f of findings) {
    const list = byRule.get(f.ruleId);
    if (list) list.push(f);
    else byRule.set(f.ruleId, [f]);
  }
  const out: Finding[] = [];
  for (const [ruleId, list] of byRule) {
    const d = dropped.get(ruleId);
    if (list.length <= max && !d) {
      out.push(...list);
      continue;
    }
    list.sort((a, b) => rank(b.severity) - rank(a.severity) || a.path.localeCompare(b.path));
    const kept = list.slice(0, max);
    const rest = list.slice(max);
    out.push(...kept);
    // The closing finding takes the place of the worst one left out.
    const worst = [...rest, ...(d ? [d] : [])].sort((a, b) => rank(b.severity) - rank(a.severity))[0];
    const count = rest.length + (d?.count ?? 0);
    if (!worst || count === 0) continue;
    out.push({
      ruleId,
      title: `${count} more of this kind are not listed`,
      severity: worst.severity,
      trigger: worst.trigger,
      gate: worst.gate,
      path: worst.path,
      why: `This check reported ${list.length + (d?.count ?? 0)} times; the ${kept.length} most severe are listed above. The first one left out is in the file named here.`,
      fix:
        d === undefined
          ? "Run the command-line tool with --all to list every one."
          : "A project that sets off one check thousands of times is unusual in itself. Treat it with suspicion.",
    });
  }
  return out;
}
