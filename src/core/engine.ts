import { mentions, rootInstructions, rootOf, sideProject } from "./place.ts";
import { base, decodeText } from "./text.ts";
import { exists, resolveInside } from "./tree.ts";
import { SEVERITIES, TRIGGERS } from "./types.ts";
import type { Emit, FileCtx, Finding, Rule, Severity, Tree, TreeRule, Trigger } from "./types.ts";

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
      // A link to a file in the project that the same checks read under its
      // own name hides nothing: say it is a link and move on.
      const target = entry.kind === "symlink" && entry.linkTarget !== undefined ? resolveInside(entry.path, entry.linkTarget) : null;
      const real = target === null || !exists(tree, target) ? undefined : tree.entries.find((e) => e.kind === "file" && e.path.toLowerCase() === target.toLowerCase());
      // The file must also be graded as if it sat where the link is: a link at
      // the top of the project to a file kept among test data would otherwise
      // borrow the lower grade that test data gets.
      const samePlace = real !== undefined && sideProject(real.path, rootOf(tree)) === sideProject(entry.path, rootOf(tree));
      if (real && samePlace && base(real.path).toLowerCase() === base(entry.path).toLowerCase() && matching.every((r) => r.match(real.path, real))) {
        record({
          ruleId: "fs/special-file-at-config-path",
          title: "Config file is a link to another one in the project",
          severity: "low",
          trigger: "unpack",
          gate: "none",
          path: entry.path,
          excerpt: `-> ${entry.linkTarget}`,
          why: "Tools that read this path get the file it points to. That file is checked under its own name; the link itself was not followed.",
          fix: "Nothing to do if the findings for the file it points to are clear.",
        });
        continue;
      }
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

  await gradeByPlace(tree, findings);
  return sort(limit(findings, dropped, options.maxPerRule ?? 25));
}

/** Moments at which a tool reads its settings from the folder it is started in. */
const PLACE_BOUND: ReadonlySet<Trigger> = new Set<Trigger>(["enter", "open-editor", "open-agent", "git", "install", "container"]);

/**
 * A settings file inside test data, an example or a template takes effect only
 * if you work inside that sub-folder. Such findings are listed one level lower
 * and say so, unless the project's own instructions send you into that folder.
 */
async function gradeByPlace(tree: Tree, findings: Finding[]): Promise<void> {
  const root = rootOf(tree);
  let instructions: string | undefined;
  for (const f of findings) {
    if (rank(f.severity) < rank("medium")) continue;
    if (!PLACE_BOUND.has(f.trigger) && f.ruleId !== "engine/rule-error") continue;
    const dir = sideProject(f.path, root);
    if (dir === undefined) continue;
    instructions ??= await rootInstructions(tree, root);
    if (mentions(instructions, dir)) continue;
    f.severity = SEVERITIES[rank(f.severity) - 1];
    f.why += ` It sits in “${dir}”, which looks like test data or an example, so it takes effect only if you work inside that folder. That is why it is listed one level lower.`;
  }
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
