import { parse, type ParseError } from "jsonc-parser";
import { lineAt, under } from "../core/text.ts";
import type { Rule } from "../core/types.ts";

type Json = Record<string, any>;

/** Every command a task could run, including the per-OS overrides. */
function taskCommands(task: Json): string[] {
  const out: string[] = [];
  for (const scope of [task, task.osx, task.linux, task.windows]) {
    if (!scope || typeof scope !== "object") continue;
    const cmd = typeof scope.command === "string" ? scope.command : scope.command?.value;
    const args = Array.isArray(scope.args)
      ? scope.args.map((a: unknown) => (typeof a === "string" ? a : (a as Json)?.value)).filter(Boolean)
      : [];
    if (typeof cmd === "string") out.push([cmd, ...args].join(" "));
  }
  if (task.type === "npm" && typeof task.script === "string") out.push(`npm run ${task.script}`);
  return out;
}

export const vscodeAutoTask: Rule = {
  id: "editor/vscode-auto-task",
  summary: "VS Code task that runs when the folder is opened",
  match: (p) => under(p, ".vscode/tasks.json") || p.toLowerCase().endsWith(".code-workspace"),

  async check(file, emit) {
    const text = await file.text();
    const errors: ParseError[] = [];
    // jsonc-parser is the parser VS Code itself uses, so we read what it reads.
    const doc: Json | undefined = parse(text, errors, { allowTrailingComma: true });

    // tasks.json: { tasks: [...] }.  *.code-workspace: { tasks: { tasks: [...] } }.
    const tasks: Json[] = Array.isArray(doc?.tasks)
      ? doc.tasks
      : Array.isArray(doc?.tasks?.tasks)
        ? doc.tasks.tasks
        : [];

    let found = 0;
    for (const task of tasks) {
      if (task?.runOptions?.runOn !== "folderOpen") continue;
      found++;
      const commands = taskCommands(task);
      const hidden = task.presentation?.reveal === "never" || task.presentation?.reveal === "silent";
      const label = typeof task.label === "string" ? task.label : "(unnamed task)";
      emit({
        title: `Task "${label}" runs as soon as the folder is opened in VS Code`,
        severity: hidden ? "critical" : "high",
        trigger: "open-editor",
        gate: "prompt",
        path: file.entry.path,
        line: lineAt(text, text.indexOf("folderOpen")),
        excerpt: commands.join("  |  ") || "(command not found; read the task by hand)",
        why:
          "VS Code runs this command by itself once you click “Yes, I trust the authors”" +
          (hidden ? ", and the task is set to keep its terminal hidden." : "."),
        fix: "Open the folder in Restricted Mode (answer “No, I don't trust the authors”) or delete this task before opening.",
      });
    }

    // Parser differential guard: if we could not find it structurally but the
    // words are there, report it anyway rather than staying silent.
    if (found === 0 && /"runOn"\s*:\s*"folderOpen"/.test(text)) {
      emit({
        title: "File mentions a run-on-folder-open task that could not be parsed",
        severity: "high",
        trigger: "open-editor",
        gate: "prompt",
        path: file.entry.path,
        line: lineAt(text, text.search(/"runOn"/)),
        why: "The file asks VS Code to run something on open, but its structure is unusual.",
        fix: "Read this file by hand before opening the folder in VS Code.",
      });
    }
  },
};
