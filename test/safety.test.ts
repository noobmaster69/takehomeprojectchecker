// Tests for the checker's own safety rules (guide section 5), not for any one check.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scan } from "../src/core/engine.ts";
import { parseGitConfig } from "../src/core/gitconfig.ts";
import { parseDotenv, parseIni, parseProperties } from "../src/core/keyvalue.ts";
import { readYaml } from "../src/core/yaml.ts";
import { zipTree } from "../src/inputs/zip.ts";
import { RULES, TREE_RULES } from "../src/rules/index.ts";
import type { Entry } from "../src/core/types.ts";
import { fill, rng, RULE_PATHS, UNITS } from "./adversarial.ts";
import { makeZip, memTree } from "./helpers.ts";

const ROOT = join(import.meta.dirname, "..");
const sources = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((d) => d.isFile() && d.name.endsWith(".ts"))
    .map((d) => join(d.parentPath, d.name));
const strip = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

// --- S1, S4, layering -----------------------------------------------------------

test("S1: nothing in the checker can start a process or evaluate text as code", () => {
  for (const file of [...sources("src"), ...sources("web")]) {
    const code = strip(readFileSync(file, "utf8"));
    assert.doesNotMatch(code, /from\s+["'](node:)?(child_process|vm|worker_threads|cluster)["']/, file);
    assert.doesNotMatch(code, /\brequire\s*\(/, file);
    assert.doesNotMatch(code, /\bimport\s*\(/, file);
    assert.doesNotMatch(code, /(^|[^.\w"'`])(eval|Function)\s*\(/m, file);
  }
});

test("S4: nothing in the checker opens a network connection", () => {
  for (const file of [...sources("src"), ...sources("web")]) {
    const code = strip(readFileSync(file, "utf8"));
    assert.doesNotMatch(code, /from\s+["'](node:)?(https?|http2|net|tls|dgram|dns)["']/, file);
    assert.doesNotMatch(code, /(^|[^.\w"'`])(fetch|XMLHttpRequest|WebSocket|EventSource|importScripts)\s*\(/m, file);
    assert.doesNotMatch(code, /\bnavigator\s*\.\s*sendBeacon\b/, file);
  }
});

test("layering: only the folder reader and the command line use Node APIs", () => {
  const allowed = new Set([join(ROOT, "src/inputs/dir.ts"), join(ROOT, "src/cli.ts")]);
  for (const file of sources("src")) {
    if (allowed.has(file)) continue;
    const code = strip(readFileSync(file, "utf8"));
    assert.doesNotMatch(code, /from\s+["']node:/, file);
    assert.doesNotMatch(code, /\b(process|Buffer|__dirname|__filename)\s*[.[(]/, file);
  }
});

test("S10: dependencies are exact versions, few, and install scripts are off", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["jsonc-parser", "smol-toml", "yaml"]);
  for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.match(String(version), /^\d+\.\d+\.\d+$/, `${name} must be pinned to an exact version`);
  }
  assert.match(readFileSync(join(ROOT, ".npmrc"), "utf8"), /^ignore-scripts=true$/m);
  for (const hook of ["preinstall", "install", "postinstall", "prepare"]) assert.equal(pkg.scripts?.[hook], undefined, hook);
});

test("the version the tool prints is the one in package.json", async () => {
  const { VERSION } = await import("../src/version.ts");
  assert.equal(VERSION, JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version);
});

// --- S6: patterns ---------------------------------------------------------------

/** Every regular expression a module exports, alone or inside arrays and tables. */
function patternsIn(value: unknown, out: RegExp[], depth = 0): void {
  if (value instanceof RegExp) out.push(value);
  else if (Array.isArray(value) && depth < 3) for (const v of value) patternsIn(v, out, depth + 1);
}

test("S6: every exported pattern finishes 1 MB of awkward input in under 50 ms", async () => {
  const patterns = new Map<string, RegExp>();
  for (const file of [...sources("src/core"), ...sources("src/rules")]) {
    const mod = await import(file);
    for (const value of Object.values(mod)) {
      const found: RegExp[] = [];
      patternsIn(value, found);
      for (const re of found) patterns.set(`${re.source}/${re.flags}`, re);
    }
  }
  assert.ok(patterns.size >= 80, `expected the pattern tables to be exported, found ${patterns.size}`);

  const MB = 1024 * 1024;
  const fixed = ["a", " ", "\t", "\n", "/", ".", "\\", "-", "0", "_0x", "a.", " -", "a/", "= ", "| "].map((u) => fill(u, MB));
  for (const original of patterns.values()) {
    // A fresh copy without the "g" flag, so one test call does not depend on the last.
    const re = new RegExp(original.source, original.flags.replace(/[gy]/g, ""));
    const literal = /[A-Za-z0-9@<>!&%~]/.exec(original.source.replace(/\\[bBdDsSwW]|\(\?[:=!<]+/g, ""))?.[0] ?? "x";
    for (const input of [...fixed, fill(literal, MB)]) {
      const t0 = performance.now();
      re.test(input);
      const ms = performance.now() - t0;
      // Measured again before failing: a garbage-collection pause is not a slow pattern.
      if (ms > 50) {
        const t1 = performance.now();
        re.test(input);
        assert.ok(performance.now() - t1 < 50, `/${original.source}/${original.flags} took ${Math.round(ms)} ms on 1 MB of ${JSON.stringify(input.slice(0, 4))}`);
      }
    }
  }
});

// --- S5/S6: whole rules on hostile files ----------------------------------------

test("every rule has a path in the hostile-input matrix", () => {
  const file: Entry = { path: "", kind: "file", size: 1000 };
  for (const rule of RULES) {
    assert.ok(RULE_PATHS.some((p) => rule.match(p, { ...file, path: p })), `add a path for ${rule.id} to test/adversarial.ts`);
  }
});

test("S5: no rule is slow on a hostile file", { timeout: 300_000 }, async () => {
  // 250 kB here keeps the suite quick; `npm run stress` runs the same matrix at 1 MB.
  // Linear code takes well under 0.4 s per file at this size. The patterns this
  // guards against took over 10 s.
  const SIZE = 250_000;
  for (const path of RULE_PATHS) {
    for (const unit of UNITS) {
      const tree = memTree({ [path]: fill(unit, SIZE) });
      const t0 = performance.now();
      const findings = await scan(tree, RULES, TREE_RULES);
      const ms = performance.now() - t0;
      assert.ok(ms < 2500, `${path} filled with ${JSON.stringify(unit)} took ${Math.round(ms)} ms`);
      assert.ok(findings.length < 400, `${path} filled with ${JSON.stringify(unit)} produced ${findings.length} findings`);
    }
  }
});

test("S5: the YAML reader refuses files built to exhaust the parser", () => {
  for (const text of [fill("[", 60_000), fill("{a: ", 60_000), fill('"', 60_000), fill("&a ", 60_000), fill("a: 1\n", 100_000)]) {
    const t0 = performance.now();
    assert.throws(() => readYaml(text), /too large|longer than|nests brackets/);
    assert.ok(performance.now() - t0 < 200);
  }
  assert.deepEqual(readYaml("a: &x {b: 1}\nc:\n  <<: *x\n"), { a: { b: 1 }, c: { b: 1 } });
});

test("S7: the YAML parser's own warnings, which quote the file, are not printed", (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const emit = t.mock.method(process, "emitWarning", () => undefined);
  readYaml("a: !!unknown-tag \u001b[31mred\n");
  assert.equal(warn.mock.callCount() + emit.mock.callCount(), 0);
  assert.throws(() => readYaml("a: [unclosed\n"), /./, "parse errors must still be thrown");
});

test("S5: a tree of 50,000 files is checked in under 5 seconds", { timeout: 60_000 }, async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 50_000; i++) files[`src/dir${i % 500}/sub${i % 7}/file${i}.${["js", "ts", "md", "json", "py"][i % 5]}`] = "export const a = 1;\n";
  const tree = memTree(files);
  const t0 = performance.now();
  await scan(tree, RULES, TREE_RULES);
  const ms = performance.now() - t0;
  assert.ok(ms < 5000, `took ${Math.round(ms)} ms`);
});

test("S5: names built to be slow do not slow the tree checks", { timeout: 60_000 }, async () => {
  const names = [`${"a/".repeat(400)}x.js`, `${".git/".repeat(300)}config`, `${"node_modules/".repeat(200)}.bin/git`, `x${" ".repeat(5000)}.exe`, `${"a.".repeat(3000)}pdf.exe`, `${"‮".repeat(2000)}.txt`, `${"../".repeat(2000)}etc`, `${".a/".repeat(1000)}b.sh`];
  const files: Record<string, string> = {};
  for (const n of names) for (let i = 0; i < 40; i++) files[`${i}/${n}`] = "x";
  const tree = memTree(files);
  const t0 = performance.now();
  const findings = await scan(tree, RULES, TREE_RULES);
  assert.ok(performance.now() - t0 < 5000, `took ${Math.round(performance.now() - t0)} ms`);
  // Paths past the limit are not silently skipped.
  const long = findings.filter((f) => f.ruleId === "fs/path-too-long");
  assert.equal(long.length, 1);
  assert.equal(long[0].severity, "high");
  assert.match(long[0].title, /^\d+ paths are too long to check$/);
});

// --- fuzzing the hand-written parsers -------------------------------------------

function mutate(bytes: Uint8Array, random: () => number): Uint8Array {
  const out = bytes.slice();
  const edits = 1 + Math.floor(random() * 6);
  for (let i = 0; i < edits; i++) {
    const at = Math.floor(random() * out.length);
    const kind = random();
    if (kind < 0.4) out[at] = Math.floor(random() * 256);
    else if (kind < 0.6) out[at] = [0, 0xff, 0x7f, 0x80][Math.floor(random() * 4)];
    else if (kind < 0.8) out.set(out.subarray(0, Math.min(8, out.length - at)), at); // copy the signature somewhere else
    else new DataView(out.buffer).setUint32(Math.min(at, out.length - 4), [0, 1, 0xffffffff, 0x7fffffff, out.length][Math.floor(random() * 5)], true);
  }
  // Sometimes cut the file short, as a broken download would.
  return random() < 0.15 ? out.subarray(0, Math.floor(random() * out.length)) : out;
}

test("fuzz: the zip reader returns or throws on damaged archives, and never hangs", { timeout: 120_000 }, async () => {
  const files = [
    { name: "p/package.json", data: `{"scripts":{"postinstall":"node a.js"}}`, deflate: true },
    { name: "p/.vscode/tasks.json", data: `{"tasks":[]}` },
    { name: "p/link", data: "../x", mode: 0o120777 },
    { name: "p/src/", data: "" },
    { name: "p/src/a.js", data: "x".repeat(3000), deflate: true },
  ];
  // Both ways of writing an archive: the classic records and the zip64 ones.
  const valid = [makeZip(files), makeZip(files, { zip64: true })];
  const random = rng(20261204);
  let threw = 0;
  for (let i = 0; i < 1500; i++) {
    const bytes = mutate(valid[i % 2], random);
    const t0 = performance.now();
    try {
      const tree = await zipTree(bytes, "fuzz.zip");
      // Whatever it lists must be readable or fail cleanly, within the size limits.
      for (const e of tree.entries.slice(0, 20)) {
        assert.ok(!e.path.startsWith("/") && !e.path.split("/").includes(".."), `seed ${i}: unsafe path ${e.path}`);
        if (e.kind === "file") await tree.read(e.path, 64 * 1024).then((b) => assert.ok(b.length <= 64 * 1024), () => undefined);
      }
      await scan(tree, RULES, TREE_RULES);
    } catch (err) {
      assert.ok(err instanceof Error, `seed ${i}: threw a non-error`);
      threw++;
    }
    assert.ok(performance.now() - t0 < 2000, `case ${i} took too long`);
  }
  assert.ok(threw > 50 && threw < 1500, `${threw} of 1500 mutated archives were rejected`);
});

test("fuzz: the text parsers return or throw on damaged input, and never hang", { timeout: 120_000 }, () => {
  const samples = [
    `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = "sh ./x.sh"\n[remote "origin"]\n\turl = https://example.invalid/x.git \\\n  continued\n[alias]\n\tco = !sh -c 'x'\n; note\n`,
    `distributionUrl=https\\://services.gradle.org/distributions/gradle-8.10-bin.zip\nkey\\u0041 : value \\\n   more\n! comment\n`,
    `registry=https://registry.npmjs.org/\n[section]\n@a:registry = "x"\n; c\nexport A='b'\nB = "c" # d\n`,
  ];
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const random = rng(4242);
  for (let i = 0; i < 3000; i++) {
    const text = dec.decode(mutate(enc.encode(samples[i % samples.length].repeat(1 + (i % 4))), random));
    const t0 = performance.now();
    for (const parser of [parseGitConfig, parseProperties, parseIni, parseDotenv]) {
      try {
        const out = parser(text);
        assert.ok(Array.isArray(out));
      } catch (err) {
        assert.ok(err instanceof Error);
      }
    }
    assert.ok(performance.now() - t0 < 500, `case ${i} took too long`);
  }
});
