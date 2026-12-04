import { decodeText } from "./text.ts";
import { SEVERITIES, TRIGGERS } from "./types.ts";
import type { Emit, FileCtx, Finding, Rule, Tree, TreeRule } from "./types.ts";

/** Config files are small. Anything larger is read only up to this many bytes. */
export const MAX_READ_BYTES = 2 * 1024 * 1024;

export async function scan(tree: Tree, rules: Rule[], treeRules: TreeRule[] = []): Promise<Finding[]> {
  const findings: Finding[] = [];

  for (const entry of tree.entries) {
    if (entry.kind === "dir") continue;
    const matching = rules.filter((r) => r.match(entry.path, entry));
    if (matching.length === 0) continue;

    // A symlink sitting where a config file is expected would let the real
    // content hide under another name. Never follow it: report it instead.
    if (entry.kind !== "file") {
      if (!matching.some((r) => r.configPath !== false)) continue;
      findings.push({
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

    let cache: Promise<Uint8Array> | undefined;
    const file: FileCtx = {
      entry,
      tree,
      bytes: () => (cache ??= tree.read(entry.path, MAX_READ_BYTES)),
      text: async () => decodeText(await file.bytes()),
    };

    for (const rule of matching) {
      const emit: Emit = (f) => findings.push({ ...f, ruleId: rule.id });
      try {
        await rule.check(file, emit);
      } catch (err) {
        // One malformed file must not end the scan, and a file our parser
        // rejects may still be accepted by the real tool. Say so.
        findings.push({
          ruleId: "engine/rule-error",
          title: `Could not analyse this file (${rule.id})`,
          severity: "medium",
          trigger: "manual",
          gate: "none",
          path: entry.path,
          excerpt: err instanceof Error ? err.message : String(err),
          why: "The checker failed on this file. Files built to confuse parsers are a known trick.",
          fix: "Read this file by hand in a plain-text viewer.",
        });
      }
    }
  }

  for (const rule of treeRules) {
    const emit: Emit = (f) => findings.push({ ...f, ruleId: rule.id });
    try {
      await rule.checkTree(tree, emit);
    } catch (err) {
      findings.push({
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

  return findings.sort(
    (a, b) =>
      TRIGGERS.indexOf(a.trigger) - TRIGGERS.indexOf(b.trigger) ||
      SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) ||
      a.path.localeCompare(b.path),
  );
}
