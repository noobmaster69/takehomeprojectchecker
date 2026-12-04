import { printable } from "../src/core/text.ts";
import { TRIGGERS } from "../src/core/types.ts";
import type { Finding } from "../src/core/types.ts";
import { gateLabel, WHEN } from "../src/report/text.ts";
import type { CheckReply } from "./worker.ts";

/** Filled in by scripts/build-web.mjs with the bundled worker code. */
declare const WORKER_SOURCE: string;
/** Filled in by scripts/build-web.mjs from package.json and the rule list. */
declare const APP_VERSION: string;
declare const CHECK_COUNT: number;

const MAX_ZIP_BYTES = 512 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

const byId = (id: string) => document.getElementById(id)!;
const drop = byId("drop");
const pick = byId("pick") as HTMLInputElement;
const status = byId("status");
const report = byId("report");

/** Create an element. Text always goes in through textContent, never innerHTML. */
function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function check(file: File): Promise<void> {
  report.replaceChildren();
  if (file.size > MAX_ZIP_BYTES) {
    status.textContent = "That file is larger than 512 MB.";
    return;
  }
  status.textContent = `Checking ${printable(file.name)}…`;
  const bytes = await file.arrayBuffer();

  const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
  const worker = new Worker(url);
  const stop = () => {
    clearTimeout(timer);
    worker.terminate();
    URL.revokeObjectURL(url);
  };
  const timer = setTimeout(() => {
    stop();
    status.textContent = "Stopped after 60 seconds. An archive that stalls a checker deserves suspicion.";
  }, TIMEOUT_MS);

  worker.onmessage = (ev: MessageEvent<CheckReply>) => {
    stop();
    if (!ev.data.ok) status.textContent = `Could not read the archive: ${printable(ev.data.error)}`;
    else render(ev.data.findings, ev.data.files);
  };
  worker.onerror = () => {
    stop();
    status.textContent = "The checker crashed on this archive. Treat it as suspicious.";
  };
  worker.postMessage({ name: file.name, bytes }, [bytes]);
}

function render(findings: Finding[], files: number): void {
  status.textContent =
    findings.length === 0
      ? `Looked at ${files} entries. Nothing that runs by itself was found. This is not a safety verdict: the code can still do anything once you run it.`
      : `Looked at ${files} entries. ${findings.length} thing(s) would run by themselves or deserve a look.`;

  for (const trigger of TRIGGERS) {
    const group = findings.filter((f) => f.trigger === trigger);
    if (group.length === 0) continue;
    const section = el("section", "group");
    section.append(el("h2", "", `${WHEN[trigger]} (${group.length})`));
    for (const f of group) {
      const card = el("article", `finding ${f.severity}`);
      const head = el("h3", "");
      head.append(el("span", "sev", f.severity), document.createTextNode(" " + printable(f.title, 200)));
      card.append(head);
      card.append(el("p", "where", `${printable(f.path)}${f.line ? ":" + f.line : ""} · ${gateLabel(f)} · ${f.ruleId}`));
      if (f.excerpt) card.append(el("pre", "", printable(f.excerpt, 300)));
      card.append(el("p", "", printable(f.why, 900)), el("p", "fix", printable(f.fix, 500)));
      section.append(card);
    }
    report.append(section);
  }
}

drop.addEventListener("dragover", (e) => e.preventDefault());
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files[0];
  if (file) void check(file);
});
pick.addEventListener("change", () => {
  const file = pick.files?.[0];
  if (file) void check(file);
  pick.value = ""; // so choosing the same file again still fires "change"
});
// A focused <label> does not activate its input from the keyboard by itself.
drop.addEventListener("keydown", (e) => {
  if (e.target !== drop || (e.key !== "Enter" && e.key !== " ")) return;
  e.preventDefault();
  pick.click();
});

byId("about").textContent = `Version ${APP_VERSION} · ${CHECK_COUNT} checks · reads files, never runs them`;
