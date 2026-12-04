// The two archives that `npm run demo` builds for people to try the checker on.
// The loaded one must keep showing something at every moment as checks change,
// and the clean one must stay quiet.
import assert from "node:assert/strict";
import { test } from "node:test";
import { scan } from "../src/core/engine.ts";
import { TRIGGERS } from "../src/core/types.ts";
import { zipTree } from "../src/inputs/zip.ts";
import { RULES, TREE_RULES } from "../src/rules/index.ts";
import { makeZip } from "./helpers.ts";

const demo: any = await import("../scripts/make-demo.mjs" as string);
const check = async (files: unknown) => scan(await zipTree(makeZip(demo.entries(files, "orders-api-takehome")), "demo.zip"), RULES, TREE_RULES);

test("demo archive: reports something at every moment, and each kind of finding once", async () => {
  const findings = await check(demo.DEMO);
  for (const trigger of TRIGGERS) {
    if (trigger === "enter") continue; // no check for that moment is built yet
    assert.ok(findings.some((f) => f.trigger === trigger), `nothing reported for "${trigger}"`);
  }
  const ids = new Set(findings.map((f) => f.ruleId));
  for (const id of [
    "fs/symlink-escapes-project", "fs/clickable-executable", "editor/vscode-auto-task", "editor/vscode-hides-files", "agent/claude-settings", "agent/mcp-servers",
    "agent/instruction-file", "text/hidden-unicode", "git/config-exec", "git/hook-present", "git/dot-git-in-archive", "install/npm-lifecycle-script", "install/npmrc",
    "install/dependency-source", "run/pre-post-script", "content/offscreen-code", "content/obfuscated-js", "content/env-injection", "content/pipe-to-shell",
    "container/compose-host-access", "container/devcontainer-host-command", "run/readme-instructions",
  ]) {
    assert.ok(ids.has(id), `${id} did not report`);
  }
  assert.ok(!ids.has("engine/rule-error"), "a file in the demo could not be analysed");
  assert.ok(findings.filter((f) => f.severity === "critical").length >= 4);
});

test("demo archive: every payload is inert", () => {
  const text = Object.values(demo.DEMO).map((spec: any) => (typeof spec === "string" ? spec : (spec.text ?? spec.link))).join("\n");
  // Every address is on a name that can never resolve.
  for (const m of text.matchAll(/(?:https?|file):\/\/([^/\s"'`)]+)/g)) {
    assert.ok(m[1].endsWith(".invalid") || m[1].startsWith("localhost"), `address is not inert: ${m[0]}`);
  }
  // Scripts that the planted commands point at are not in the archive.
  for (const missing of [".vscode/env.js", ".git/hooks/watch", "tools/notes-server.js"]) assert.ok(!(missing in demo.DEMO), missing);
});

test("clean archive: the same project without the planted files reports nothing", async () => {
  assert.deepEqual(await check(demo.CLEAN), []);
});
