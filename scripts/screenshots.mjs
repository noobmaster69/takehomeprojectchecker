// Takes the screenshots the README shows: the built page checking the two demo archives.
//
// Usage: node scripts/screenshots.mjs [output-folder]     (default: docs/screenshots)
//
// Run `npm run build` first. Playwright is deliberately not a dependency of this
// project; scripts/browser-check.mjs says how to make it resolvable.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { makeZip } from "../test/helpers.ts";
import { CLEAN, DEMO, entries } from "./make-demo.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");

const out = process.argv[2] ?? "docs/screenshots";
const WIDTH = 820;
/** Space left below the page's last line. */
const MARGIN = 28;
/** Space left around a cut between two findings. They sit 12px apart, so more would show the neighbour. */
const GAP = 8;

const work = mkdtempSync(join(tmpdir(), "takehome-shots-"));
const archive = (name, files) => {
  const path = join(work, name);
  writeFileSync(path, makeZip(entries(files, "orders-api-takehome")));
  return path;
};
const demoZip = archive("orders-api-takehome.zip", DEMO);
const cleanZip = archive("orders-api-clean.zip", CLEAN);

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: WIDTH, height: 700 },
  deviceScaleFactor: 2,
  colorScheme: "light",
});
const page = await context.newPage();
const frame = await context.newPage();
await page.bringToFront();
await page.goto(pathToFileURL(resolve("dist/takehome-check.html")).href);

/** Where an element starts and ends, measured from the top of the page. */
const edges = (selector) =>
  page.locator(selector).evaluate((node) => {
    const box = node.getBoundingClientRect();
    return { top: box.top + window.scrollY, bottom: box.bottom + window.scrollY };
  });

/**
 * Save the strip of the page between two heights, with a thin border around it.
 * The border is drawn on a second page: the checker's own page forbids added styles.
 */
async function save(name, top, bottom) {
  const y = Math.max(0, Math.floor(top));
  const strip = await page.screenshot({
    fullPage: true,
    clip: { x: 0, y, width: WIDTH, height: Math.ceil(bottom) - y },
  });
  await frame.setContent(
    `<body style="margin:0"><div id="frame" style="display:inline-block;line-height:0;overflow:hidden;` +
      `border:1px solid #d0d7de;border-radius:10px"><img width="${WIDTH}" src="data:image/png;base64,${strip.toString("base64")}"></div>`,
  );
  await frame.locator("#frame img").evaluate((img) => img.decode());
  const path = join(out, name);
  await frame.locator("#frame").screenshot({ path, omitBackground: true });
  console.log(path);
}

async function drop(zip, expected) {
  await page.setInputFiles("#pick", zip);
  await page.waitForFunction((text) => document.getElementById("status").textContent.includes(text), expected);
}

mkdirSync(out, { recursive: true });
try {
  // 1. The page as it opens.
  await save("1-open.png", 0, (await edges("#about")).bottom + MARGIN);

  // 2. The demo project: the summary line, the first group and the start of the second.
  await drop(demoZip, "would run by themselves");
  await save("2-report.png", 0, (await edges("#report section.group:nth-of-type(2) article:nth-of-type(1)")).bottom + GAP);

  // 3. Two findings up close: what an AI coding agent would be made to do.
  const agent = '#report section.group:has(h2:text("AI coding agent"))';
  await save("3-findings.png", (await edges(`${agent} h2`)).top - GAP, (await edges(`${agent} article:nth-of-type(2)`)).bottom + GAP);

  // 4. The same project with nothing in it that runs by itself.
  await drop(cleanZip, "Nothing that runs by itself");
  await save("4-clean.png", 0, (await edges("#about")).bottom + MARGIN);
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
}
