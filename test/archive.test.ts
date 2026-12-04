import assert from "node:assert/strict";
import { test } from "node:test";
import { scan } from "../src/core/engine.ts";
import { zipTree } from "../src/inputs/zip.ts";
import { RULES, TREE_RULES } from "../src/rules/index.ts";
import { makeZip, memTree, type ZipSpec } from "./helpers.ts";

const zip = async (files: ZipSpec[]) => scan(await zipTree(makeZip(files), "t.zip"), RULES, TREE_RULES);
const folder = (files: Parameters<typeof memTree>[0]) => scan(memTree(files), RULES, TREE_RULES);
const of = <T extends { ruleId: string }>(fs: T[], id: string) => fs.filter((f) => f.ruleId === id);
const f = (name: string, data = "x"): ZipSpec => ({ name, data });

test("archive-unsafe-path: names that leave the folder, one finding per kind", async () => {
  const fs = of(await zip([f("ok/a.txt"), f("../evil.sh"), f("x/../../evil2.sh"), f("/etc/cron.d/job"), f("C:\\Users\\x\\run.bat"), f("a\\b.txt"), f("nul\0.txt")]), "fs/archive-unsafe-path");
  assert.deepEqual(fs.map((x) => x.title).sort(), [
    "Archive entry climbs out of the folder you unpack into",
    "Archive entry has an absolute path",
    "Archive entry name contains a NUL byte",
    "Archive entry names use backslashes",
  ]);
  assert.ok(fs.every((x) => x.severity === "critical" && x.trigger === "unpack"));
  assert.match(fs.find((x) => x.title.includes("climbs"))!.excerpt!, /and 1 more like it/);
});

test("archive-unsafe-path: clean archive and plain folders produce nothing; backslash traversal is caught", async () => {
  assert.deepEqual(of(await zip([f("proj/a.txt"), f("proj/src/..hidden"), f("proj/a..b/c")]), "fs/archive-unsafe-path"), []);
  assert.deepEqual(of(await folder({ "a\\b.txt": "x" }), "fs/archive-unsafe-path"), []);
  const fs = of(await zip([f("docs\\..\\..\\evil.sh")]), "fs/archive-unsafe-path");
  assert.equal(fs.length, 1);
  assert.match(fs[0].title, /climbs/);
});

test("archive-duplicate-name: exact copies are high, case or accent twins are medium", async () => {
  const fs = of(
    await zip([f("p/package.json", "{}"), f("p/package.json", `{"scripts":{"postinstall":"node x.js"}}`), f("p/README.md"), f("p/readme.MD"), f("p/caf\u00e9.txt"), f("p/cafe\u0301.txt"), f("p/one.txt")]),
    "fs/archive-duplicate-name",
  );
  assert.deepEqual(fs.map((x) => [x.severity, x.path]), [["high", "p/package.json"], ["medium", "p/caf\u00e9.txt"], ["medium", "p/README.md"]]);
  assert.deepEqual(of(await zip([f("p/a.txt"), f("p/b.txt"), f("p/"), f("p/")]), "fs/archive-duplicate-name"), []);
});

test("archive-duplicate-name: the copy that was read is the last one, and it is still checked", async () => {
  const fs = await zip([f("p/package.json", "{}"), f("p/package.json", `{"scripts":{"postinstall":"node x.js"}}`)]);
  assert.ok(of(fs, "install/npm-lifecycle-script").length >= 1);
});

test("archive-header-mismatch: a local header that disagrees with the directory", async () => {
  const clean = makeZip([f("p/safe.txt", "hello")]);
  assert.deepEqual(of(await scan(await zipTree(clean, "t.zip"), RULES, TREE_RULES), "fs/archive-header-mismatch"), []);

  // Same archive, but the entry's own header carries a different name.
  const renamed = clean.slice();
  renamed.set(new TextEncoder().encode("p/evil.txt"), 30);
  const fs = of(await scan(await zipTree(renamed, "t.zip"), RULES, TREE_RULES), "fs/archive-header-mismatch");
  assert.equal(fs.length, 1);
  assert.equal(fs[0].severity, "high");
  assert.match(fs[0].excerpt!, /p\/evil\.txt/);

  // And one where only the size differs.
  const resized = clean.slice();
  new DataView(resized.buffer).setUint32(22, 9999, true);
  assert.match(of(await scan(await zipTree(resized, "t.zip"), RULES, TREE_RULES), "fs/archive-header-mismatch")[0].excerpt!, /different sizes/);
});

test("archive-bomb: an entry that claims to expand enormously", async () => {
  const bytes = makeZip([{ name: "p/big.bin", data: "0".repeat(2000), deflate: true }]);
  assert.deepEqual(of(await scan(await zipTree(bytes, "t.zip"), RULES, TREE_RULES), "fs/archive-bomb"), []);
  // Rewrite the stated size in both headers to 3 GB.
  const dv = new DataView(bytes.buffer);
  let cen = -1;
  for (let i = bytes.length - 4; i > 0; i--) if (dv.getUint32(i, true) === 0x02014b50) cen = i;
  dv.setUint32(22, 3_000_000_000, true);
  dv.setUint32(cen + 24, 3_000_000_000, true);
  const fs = of(await scan(await zipTree(bytes, "t.zip"), RULES, TREE_RULES), "fs/archive-bomb");
  assert.deepEqual(fs.map((x) => x.title), ["Archive says it unpacks to more than 2 GB", "Archive entry expands to more than 100 times its size"]);
});

test("symlink-escapes-project: the single top folder of an archive is the project", async () => {
  const fs = of(
    await zip([f("proj/README.md"), { name: "proj/src/a", data: "../../other/secret", mode: 0o120777 }, { name: "proj/src/b", data: "../README.md", mode: 0o120777 }, { name: "proj/c", data: "..", mode: 0o120777 }]),
    "fs/symlink-escapes-project",
  );
  assert.deepEqual(fs.map((x) => x.path), ["proj/c", "proj/src/a"]);
});

test("clickable-executable: graded by how readable and how routine the file is", async () => {
  const fs = of(
    await folder({
      "setup.command": "#!/bin/sh\n", "Docs.app/Contents/MacOS/Docs": "x", "Docs.app/Contents/Info.plist": "x", "tools/run.bat": "@echo off\n",
      "gradlew.bat": "x", "gradle/wrapper/gradle-wrapper.jar": "x", "lib/helper.jar": "x", "Start.LNK": "x", "src/index.js": "x", "node_modules/a/a.exe": "x",
    }),
    "fs/clickable-executable",
  );
  assert.deepEqual(Object.fromEntries(fs.map((x) => [x.path, x.severity])), {
    "setup.command": "high", "Docs.app": "high", "tools/run.bat": "low", "gradlew.bat": "low",
    "gradle/wrapper/gradle-wrapper.jar": "low", "lib/helper.jar": "low", "Start.LNK": "high",
  });
  assert.deepEqual(of(await folder({ "src/app.js": "x", "docs/commands.md": "x", "bin/run": "x" }), "fs/clickable-executable"), []);
});

test("disguised-name: double extensions, hidden characters, padding and trailing dots", async () => {
  const fs = of(
    await folder({
      "invoice.pdf.exe": "x", "report\u202Efdp.exe": "x", "notes.txt ": "x", "a/\u200bb/file.txt": "x", "a/\u200bb/other.txt": "x",
      "photo.jpg      .scr": "x", "line\nbreak.txt": "x", "tasks.json.": "x",
    }),
    "fs/disguised-name",
  );
  assert.deepEqual(fs.map((x) => x.path).sort(), ["a/\u200bb", "invoice.pdf.exe", "line\nbreak.txt", "notes.txt ", "photo.jpg      .scr", "report\u202Efdp.exe", "tasks.json."].sort());
  assert.ok(fs.every((x) => x.severity === "high"));
  assert.match(fs.find((x) => x.path.startsWith("report"))!.why, /different order/);
  assert.deepEqual(of(await folder({ "my.file.name.txt": "x", "archive.tar.gz": "x", "a b/c d.md": "x", "data.csv.gz": "x", "é/ü.txt": "x" }), "fs/disguised-name"), []);
});

// --- zip64 ----------------------------------------------------------------------

test("zip64: sizes and offsets written the 64-bit way are read, and the files are checked as usual", async () => {
  const files = [
    { name: "p/package.json", data: JSON.stringify({ scripts: { postinstall: "node setup.js" } }), deflate: true },
    { name: "p/src/a.js", data: "x".repeat(5000), deflate: true },
    { name: "p/notes.txt", data: "plain" },
    { name: "p/link", data: "../../outside", mode: 0o120777 },
  ];
  const tree = await zipTree(makeZip(files, { zip64: true }), "big.zip");
  assert.deepEqual(tree.entries.map((e) => [e.path, e.kind, e.size]), [["p/package.json", "file", files[0].data.length], ["p/src/a.js", "file", 5000], ["p/notes.txt", "file", 5], ["p/link", "symlink", 13]]);
  assert.equal(new TextDecoder().decode(await tree.read("p/notes.txt", 100)), "plain");
  assert.equal((await tree.read("p/src/a.js", 1 << 20)).length, 5000);
  assert.equal(tree.entries[3].linkTarget, "../../outside");
  const fs = await scan(tree, RULES, TREE_RULES);
  assert.deepEqual(fs.map((f) => f.ruleId).sort(), ["fs/symlink-escapes-project", "install/npm-lifecycle-script"]);
});

test("zip64: an archive with more than 65,535 entries is read in full", async () => {
  const files = Array.from({ length: 66_000 }, (_, i) => ({ name: `p/f${i}.txt`, data: "" }));
  files.push({ name: "p/.vscode/tasks.json", data: JSON.stringify({ tasks: [{ label: "x", command: "node x.js", runOptions: { runOn: "folderOpen" } }] }) });
  const tree = await zipTree(makeZip(files, { zip64: true }), "many.zip");
  assert.equal(tree.entries.length, 66_001);
  assert.deepEqual(of(await scan(tree, RULES, TREE_RULES), "editor/vscode-auto-task").length, 1);
  // Exactly 65,535 entries without zip64 is an ordinary archive too.
  assert.equal((await zipTree(makeZip(files.slice(0, 65_535)), "edge.zip")).entries.length, 65_535);
});

test("zip64: directory records that disagree, or are missing, are refused with a reason", async () => {
  const files = [{ name: "p/a.txt", data: "a" }, { name: "p/b.txt", data: "b" }];
  await assert.rejects(zipTree(makeZip(files, { zip64: true, classic: { total: 1, offset: 0xffffffff } }), "x.zip"), /two directory records that disagree/);
  await assert.rejects(zipTree(makeZip(files, { zip64: true, classic: { total: 0xffff, offset: 0 } }), "x.zip"), /two directory records that disagree/);
  await assert.rejects(zipTree(makeZip(files, { zip64: true, dropZip64Records: true }), "x.zip"), /zip64 directory record is missing/);
  // A zip64 record that agrees with the older one is fine (some tools always write both).
  const good = makeZip(files, { zip64: true });
  const classicOffset = new DataView(good.buffer).getBigUint64(good.length - 22 - 20 - 56 + 48, true);
  const both = makeZip(files, { zip64: true, classic: { total: 2, offset: Number(classicOffset) } });
  assert.equal((await zipTree(both, "x.zip")).entries.length, 2);
  // A size too large for any real file is kept as "too large", and reported by the bomb check.
  const huge = makeZip([{ name: "p/a.txt", data: "a" }], { zip64: true });
  const view = new DataView(huge.buffer);
  const central = Number(view.getBigUint64(huge.length - 22 - 20 - 56 + 48, true));
  view.setBigUint64(central + 46 + 7 + 4 + 4, 0xffff_ffff_ffff_ffffn, true);
  const tree = await zipTree(huge, "x.zip");
  assert.equal(tree.entries[0].size, Number.MAX_SAFE_INTEGER);
  assert.ok((await scan(tree, RULES, TREE_RULES)).some((f) => f.ruleId === "fs/archive-bomb"));
});
