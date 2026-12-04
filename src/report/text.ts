import { printable } from "../core/text.ts";
import { TRIGGERS } from "../core/types.ts";
import type { Finding, Gate, Severity, Trigger } from "../core/types.ts";

export const WHEN: Record<Trigger, string> = {
  unpack: "When you unpack it",
  enter: "When you cd into the folder",
  "open-editor": "When you open it in an editor",
  "open-agent": "When you start an AI coding agent in it",
  git: "When any git command runs",
  install: "When you install dependencies",
  run: "When you build, test or run it",
  container: "When you start its containers",
  manual: "Only if you run it yourself",
};

export const GATE: Record<Gate, string> = {
  none: "runs without asking",
  prompt: "runs after one trust click",
  "opt-in": "runs only if you enabled a setting earlier",
};

/**
 * How a finding comes to run, in words. Things the candidate would have to do
 * by hand, and things listed only for information, do not "run without asking".
 */
export function gateLabel(f: Pick<Finding, "trigger" | "severity" | "gate">): string {
  if (f.trigger === "manual") return "only if you do it yourself";
  if (f.severity === "info") return "does not run by itself";
  return GATE[f.gate];
}

const COLOR: Record<Severity, string> = {
  critical: "\x1b[1;31m",
  high: "\x1b[31m",
  medium: "\x1b[33m",
  low: "\x1b[36m",
  info: "\x1b[2m",
};

export function renderText(findings: Finding[], source: string, color: boolean): string {
  const paint = (sev: Severity, s: string) => (color ? `${COLOR[sev]}${s}\x1b[0m` : s);
  const out: string[] = [];
  out.push(`Checked: ${printable(source, 200)}`);

  if (findings.length === 0) {
    out.push("", "Nothing that runs by itself was found.");
    out.push("This is not a safety verdict: the code can still do anything once you run it.");
    return out.join("\n") + "\n";
  }

  for (const trigger of TRIGGERS) {
    const group = findings.filter((f) => f.trigger === trigger);
    if (group.length === 0) continue;
    out.push("", `${WHEN[trigger]} (${group.length})`);
    for (const f of group) {
      const where = f.line ? `${printable(f.path)}:${f.line}` : printable(f.path);
      out.push(`  ${paint(f.severity, f.severity.toUpperCase().padEnd(8))} ${printable(f.title, 200)}`);
      out.push(`           ${where}  [${f.ruleId}, ${gateLabel(f)}]`);
      if (f.excerpt) out.push(`           > ${printable(f.excerpt, 300)}`);
      // Explanations sometimes quote a name from the project, so they are escaped too.
      out.push(`           ${printable(f.why, 900)}`);
      out.push(`           Do: ${printable(f.fix, 500)}`);
    }
  }
  out.push("", "This report lists what would run and when. It does not judge whether the code is safe to run.");
  return out.join("\n") + "\n";
}
