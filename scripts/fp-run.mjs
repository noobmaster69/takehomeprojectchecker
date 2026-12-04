// False-positive run (guide section 11): check many popular open-source
// projects and count what each check reports. Honest projects should produce
// no critical findings, high findings in under 2% of them, medium in under 15%.
//
//   node scripts/fp-run.mjs                      download the repositories in scripts/fp-repos.txt
//   node scripts/fp-run.mjs --dir <folder>       check every .zip and every sub-folder already in <folder>
//   node scripts/fp-run.mjs --out <folder>       where the cache, lock file and results go (default fp-results)
//
// Archives are downloaded and read as zips. Nothing is unpacked and nothing
// from them is run. Each archive is fetched at the commit recorded in
// scripts/fp-lock.txt (the commits the numbers in the README were measured on).
// A repository with no recorded commit is fetched at its latest one, and every
// run writes what it used to <out>/lock.txt, so results can be compared.
//
//   --latest    ignore the recorded commits and fetch every repository as it is today
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scan } from "../src/core/engine.ts";
import { printable } from "../src/core/text.ts";
import { SEVERITIES } from "../src/core/types.ts";
import { dirTree } from "../src/inputs/dir.ts";
import { zipTree } from "../src/inputs/zip.ts";
import { RULES, TREE_RULES } from "../src/rules/index.ts";

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const out = option("--out") ?? "fp-results";
const localDir = option("--dir");
const MAX_ZIP = 512 * 1024 * 1024;
const BUDGET = { critical: 0, high: 0.02, medium: 0.15 };
// The checker stops at 100,000 entries. A few very large repositories have
// more, and leaving them out would make this run kinder than it should be.
const LIMITS = { maxEntries: 400_000 };

await mkdir(join(out, "zips"), { recursive: true });

/** The commit a GitHub archive was made from: GitHub writes it in the zip comment. */
function commitOf(bytes) {
  const tail = bytes.subarray(Math.max(0, bytes.length - 100));
  const text = new TextDecoder("latin1").decode(tail);
  return /[0-9a-f]{40}$/.exec(text)?.[0];
}

/** Fetch, waiting and trying again when the server says "slow down" or has a bad moment. */
async function download(url) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return res;
    const retry = res.status === 429 || res.status >= 500;
    if (!retry || attempt === 5) throw new Error(`download failed: HTTP ${res.status}`);
    const asked = Number(res.headers.get("retry-after"));
    const wait = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 300) : 20 * 2 ** (attempt - 1);
    process.stderr.write(`      HTTP ${res.status}, waiting ${wait} s before trying again\n`);
    await new Promise((done) => setTimeout(done, wait * 1000));
  }
}

/** name -> { tree } for every project to check. */
async function* projects() {
  if (localDir) {
    for (const name of (await readdir(localDir)).sort()) {
      const path = join(localDir, name);
      const st = await stat(path);
      if (st.isDirectory()) yield { name, load: () => dirTree(path) };
      else if (name.endsWith(".zip") && st.size <= MAX_ZIP) yield { name, load: async () => zipTree(new Uint8Array(await readFile(path)), name, LIMITS) };
    }
    return;
  }
  const list = (await readFile(new URL("fp-repos.txt", import.meta.url), "utf8")).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  // The commits the published numbers were measured on ship with the script;
  // a lock file in the output folder, from an earlier run there, wins over them.
  const lock = new Map();
  for (const source of [new URL("fp-lock.txt", import.meta.url), join(out, "lock.txt")]) {
    try {
      for (const line of (await readFile(source, "utf8")).split("\n")) {
        const [repo, sha] = line.trim().split("@");
        if (repo && /^[0-9a-f]{40}$/.test(sha ?? "")) lock.set(repo, sha);
      }
    } catch {
      // no lock file there yet
    }
  }
  if (args.includes("--latest")) lock.clear();
  for (const repo of list) {
    yield {
      name: repo,
      load: async () => {
        const file = join(out, "zips", repo.replace("/", "__") + ".zip");
        let bytes;
        try {
          bytes = new Uint8Array(await readFile(file));
        } catch {
          const res = await download(`https://codeload.github.com/${repo}/zip/${lock.get(repo) ?? "HEAD"}`);
          bytes = new Uint8Array(await res.arrayBuffer());
          if (bytes.length > MAX_ZIP) throw new Error("archive is larger than 512 MB");
          await writeFile(file, bytes);
        }
        const sha = commitOf(bytes);
        if (sha) lock.set(repo, sha);
        await writeFile(join(out, "lock.txt"), [...lock].map(([r, s]) => `${r}@${s}`).join("\n") + "\n");
        return zipTree(bytes, repo, LIMITS);
      },
    };
  }
}

/** ruleId -> severity -> { projects: Set, count, samples[] } */
const table = new Map();
const worstPer = new Map();
const failed = [];
let checked = 0;
let slowest = { ms: 0, name: "" };

for await (const project of projects()) {
  try {
    const tree = await project.load();
    const t0 = performance.now();
    const findings = await scan(tree, RULES, TREE_RULES, { maxPerRule: Infinity });
    const ms = performance.now() - t0;
    if (ms > slowest.ms) slowest = { ms, name: project.name };
    checked++;
    let worst = -1;
    for (const f of findings) {
      worst = Math.max(worst, SEVERITIES.indexOf(f.severity));
      const key = `${f.ruleId}\t${f.severity}`;
      let row = table.get(key);
      if (!row) table.set(key, (row = { ruleId: f.ruleId, severity: f.severity, projects: new Set(), count: 0, samples: [] }));
      row.projects.add(project.name);
      row.count++;
      if (row.samples.length < 5 && !row.samples.some((s) => s.project === project.name)) {
        row.samples.push({ project: project.name, path: printable(f.path, 120), title: printable(f.title, 120), excerpt: printable(f.excerpt ?? "", 160) });
      }
    }
    worstPer.set(project.name, worst);
    process.stderr.write(`${String(checked).padStart(4)}  ${project.name}  ${findings.length} findings, ${Math.round(ms)} ms\n`);
  } catch (err) {
    failed.push(`${project.name}: ${err instanceof Error ? err.message : String(err)}`);
    process.stderr.write(`   !  ${project.name}  ${failed[failed.length - 1]}\n`);
  }
}

const rows = [...table.values()].sort((a, b) => SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) || b.projects.size - a.projects.size);
const lines = [`# False-positive run`, ``, `${checked} projects checked, ${failed.length} could not be read. Slowest: ${slowest.name} (${Math.round(slowest.ms)} ms).`, ``];
lines.push(`## Budget`, ``, `| Severity | Projects with at least one | Share | Allowed |`, `|---|---|---|---|`);
let over = false;
for (const sev of ["critical", "high", "medium"]) {
  const hit = new Set(rows.filter((r) => r.severity === sev).flatMap((r) => [...r.projects])).size;
  const share = checked === 0 ? 0 : hit / checked;
  const bad = sev === "critical" ? hit > 0 : share >= BUDGET[sev];
  over ||= bad;
  lines.push(`| ${sev} | ${hit} | ${(share * 100).toFixed(1)}% | ${sev === "critical" ? "none" : `under ${BUDGET[sev] * 100}%`}${bad ? " **over**" : ""} |`);
}
lines.push(``, `## By check`, ``, `| Check | Severity | Projects | Findings |`, `|---|---|---|---|`);
for (const r of rows) lines.push(`| \`${r.ruleId}\` | ${r.severity} | ${r.projects.size} | ${r.count} |`);
lines.push(``, `## Samples`, ``);
for (const r of rows) {
  if (r.severity === "info") continue;
  lines.push(`### \`${r.ruleId}\` (${r.severity})`, ``);
  for (const s of r.samples) lines.push(`- **${s.project}** \`${s.path}\`: ${s.title}${s.excerpt ? `\n  \`${s.excerpt.replaceAll("`", "'")}\`` : ""}`);
  lines.push(``);
}
if (failed.length > 0) lines.push(`## Could not be read`, ``, ...failed.map((f) => `- ${printable(f, 200)}`), ``);

await writeFile(join(out, "report.md"), lines.join("\n"));
await writeFile(join(out, "report.json"), JSON.stringify({ checked, failed, rows: rows.map((r) => ({ ...r, projects: [...r.projects] })) }, null, 2));
console.log(lines.slice(0, 12 + rows.length).join("\n"));
console.log(`\nFull report: ${join(out, "report.md")}`);
if (over) process.exitCode = 1;
