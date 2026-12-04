// Opens dist/takehome-check.html in a real browser and runs the Step 13 checklist.
// Usage: node scripts/browser-check.mjs [chromium|firefox|webkit] [screenshot.png]
//
// Playwright is deliberately NOT a dependency of this project (safety rule S10).
// Install it somewhere else (for example `npm i -g playwright`) and make it
// resolvable, e.g. NODE_PATH=$(npm root -g) node scripts/browser-check.mjs firefox
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { makeZip } from "../test/helpers.ts";

const require = createRequire(import.meta.url);
const playwright = require("playwright");
const browserName = process.argv[2] ?? "chromium";
const screenshot = process.argv[3];

const page_url = pathToFileURL(resolve("dist/takehome-check.html")).href;
const work = mkdtempSync(join(tmpdir(), "takehome-browser-"));
const results = [];
const ok = (name) => {
  results.push(name);
  console.log(`  ok  ${name}`);
};

// --- fixtures (all inert) ---------------------------------------------------
execFileSync(process.execPath, ["scripts/make-sample.mjs", work], { stdio: "ignore" });
const sampleZip = join(work, "acme-takehome.zip");

const HOSTILE = "<img src=x onerror=alert(1)>";
const hostileZip = join(work, `${HOSTILE}.zip`);
writeFileSync(
  hostileZip,
  makeZip([
    {
      name: `${HOSTILE}/package.json`,
      data: JSON.stringify({ scripts: { postinstall: `echo "<script>alert(2)</script>" && node -e 1` } }),
    },
    { name: `${HOSTILE}.json`, data: "{}" },
  ]),
);
const trickyZip = join(work, "tricky.zip");
writeFileSync(
  trickyZip,
  makeZip([
    { name: "proj/README.md", data: "# exercise\n" },
    { name: "proj/../../.bashrc", data: "echo inert-fixture\n" },
    { name: "proj/.yarnrc.yml", data: "[".repeat(1024 * 1024), deflate: true },
  ]),
);
const notZip = join(work, "notes.txt");
writeFileSync(notZip, "this is not a zip file\n");
const hugeZip = join(work, "huge.zip");
execFileSync("truncate", ["-s", "513M", hugeZip]); // sparse: uses no disk

// --- browser ----------------------------------------------------------------
const browser = await playwright[browserName].launch();
const context = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: 900, height: 1100 } });
const page = await context.newPage();

const consoleProblems = [];
const requests = [];
const dialogs = [];
page.on("console", (m) => {
  if (m.type() === "error" || m.type() === "warning") consoleProblems.push(`${m.type()}: ${m.text()}`);
});
page.on("pageerror", (e) => consoleProblems.push(`pageerror: ${e.message}`));
page.on("request", (r) => requests.push(r.url()));
page.on("dialog", (d) => {
  dialogs.push(d.message());
  void d.dismiss();
});

const status = page.locator("#status");
const settled = async () => {
  await page.waitForFunction(() => {
    const t = document.getElementById("status").textContent;
    return t !== "" && !t.startsWith("Checking");
  });
  return (await status.textContent()) ?? "";
};
const pickFile = async (path) => {
  await page.setInputFiles("#pick", path);
  return settled();
};

try {
  await page.goto(page_url);

  // 1. Sample zip through the file picker: seven findings, timeline order.
  let text = await pickFile(sampleZip);
  assert.match(text, /7 thing\(s\)/, text);
  const headings = await page.locator("#report h2").allTextContents();
  assert.deepEqual(headings, [
    "When you unpack it (1)",
    "When you open it in an editor (1)",
    "When you start an AI coding agent in it (1)",
    "When any git command runs (3)",
    "When you install dependencies (1)",
  ]);
  assert.equal(await page.locator("#report article.finding").count(), 7);
  ok("sample zip: seven findings in timeline order");
  assert.match((await page.locator("#about").textContent()) ?? "", /^Version \d+\.\d+\.\d+ · \d+ checks/);
  ok("footer shows the version and the number of checks");
  if (screenshot) await page.screenshot({ path: screenshot, fullPage: true });

  // 1b. The same zip through a real drop event.
  await page.reload();
  const bytes = [...(await import("node:fs")).readFileSync(sampleZip)];
  const dt = await page.evaluateHandle((b) => {
    const d = new DataTransfer();
    d.items.add(new File([new Uint8Array(b)], "dropped.zip", { type: "application/zip" }));
    return d;
  }, bytes);
  await page.dispatchEvent("#drop", "dragover", { dataTransfer: dt });
  await page.dispatchEvent("#drop", "drop", { dataTransfer: dt });
  assert.match(await settled(), /7 thing\(s\)/);
  ok("sample zip: drag and drop works");

  // 4. Not a zip, and a zip over the size limit: both give a clear message.
  text = await pickFile(notZip);
  assert.match(text, /Could not read the archive: not a zip file/, text);
  assert.equal(await page.locator("#report article").count(), 0);
  ok("non-zip file: clear message, empty report");

  text = await pickFile(hugeZip);
  assert.match(text, /larger than 512 MB/, text);
  ok("513 MB file: refused before reading");

  // 5. Hostile names and commands render as text, never as markup.
  text = await pickFile(hostileZip);
  assert.match(text, /thing\(s\)/, text);
  const reportText = (await page.locator("#report").textContent()) ?? "";
  assert.ok(reportText.includes(`${HOSTILE}/package.json`), "hostile path should be visible as text");
  assert.ok(reportText.includes("<script>alert(2)</script>"), "hostile excerpt should be visible as text");
  assert.equal(await page.locator("#report img, #report script, #status img").count(), 0);
  assert.deepEqual(dialogs, []);
  ok("hostile file name and command: rendered as text, nothing executed");

  // 5b. Archives built to mislead an unpacker or stall a parser still get a report.
  text = await pickFile(trickyZip);
  assert.match(text, /thing\(s\)/, text);
  const tricky = (await page.locator("#report").textContent()) ?? "";
  assert.ok(tricky.includes("climbs out of the folder you unpack into"), "path traversal entry should be reported");
  assert.ok(tricky.includes("Could not analyse this file"), "a file the parser refuses should be reported, not skipped");
  ok("hostile archive (path traversal, parser bomb): reported within the time limit");

  // 6. Keyboard: the drop zone takes focus, and Enter / Space open the picker.
  await page.reload();
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "drop");
  for (const key of ["Enter", "Space"]) {
    const chooser = page.waitForEvent("filechooser", { timeout: 3000 });
    await page.keyboard.press(key);
    await chooser;
  }
  ok("keyboard: drop zone is focusable; Enter and Space open the picker");
  assert.equal(await status.getAttribute("role"), "status");
  assert.equal(await status.getAttribute("aria-live"), "polite");
  ok("status line is an aria-live region");

  // 2. No policy violations or script errors at any point.
  assert.deepEqual(consoleProblems, []);
  ok("console: no errors, no content-security-policy violations");

  // 3. Nothing but the page itself and its own blob worker was ever requested.
  const external = requests.filter((u) => u !== page_url && !u.startsWith("blob:"));
  assert.deepEqual(external, []);
  ok(`network: zero requests besides the page and its blob worker (${requests.length} total)`);

  // The policy is enforced, not just declared: a fetch from the page must fail.
  const blocked = await page.evaluate(() => fetch("https://example.invalid/").then(() => "sent", () => "blocked"));
  assert.equal(blocked, "blocked");
  ok("content security policy blocks an outgoing request");

  console.log(`\n${browserName} ${browser.version()}: ${results.length} checks passed`);
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
}
