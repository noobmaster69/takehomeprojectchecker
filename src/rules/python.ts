// Python install-time checks (guide section 9.6).
import { parse as parseToml } from "smol-toml";
import { listWords } from "../core/commands.ts";
import { parseIni } from "../core/keyvalue.ts";
import { base, hasSegment, named } from "../core/text.ts";
import type { Emit, Rule, Severity } from "../core/types.ts";

type Json = Record<string, any>;

const notInstalled = (p: string): boolean => !hasSegment(p, "node_modules") && !hasSegment(p, "site-packages");
const install = { trigger: "install", gate: "none" } as const;

// Uses, not mentions: "requests>=2.0" in a dependency list is not a network call.
const NETWORK = /\b(urlopen|urlretrieve)\s*\(|\b(requests|httpx)\s*\.\s*(get|post|put|request|Session)\s*\(|\bsocket\s*\.\s*(socket|create_connection)\s*\(|\bhttp\.client\b|\bftplib\b|^[ \t]{0,40}(import|from)[ \t]{1,8}(urllib|requests|httpx|socket|aiohttp)\b/m;
const PROCESS = /\b(subprocess|os\.system|os\.popen|pty\.spawn)\b/;
const DECODE = /\b(b64decode|a85decode|marshal\.loads|zlib\.decompress|codecs\.decode|bytes\.fromhex)\b/;
const RUNS_TEXT = /\b(exec|eval)\s*\(|\b__import__\s*\(/;
export const SETUP_PATTERNS: RegExp[] = [NETWORK, PROCESS, DECODE, RUNS_TEXT];

export const pythonBuild: Rule = {
  id: "install/python-build",
  summary: "Python build script or in-project build backend, which runs when the project is installed",
  match: (p) => notInstalled(p) && (named(p, "setup.py") || named(p, "pyproject.toml")),

  async check(file, emit) {
    const text = await file.text();
    const path = file.entry.path;
    if (named(path, "setup.py")) {
      const sample = text.slice(0, 400_000);
      const network = NETWORK.test(sample);
      const process = PROCESS.test(sample);
      const decodes = DECODE.test(sample) && (process || RUNS_TEXT.test(sample));
      const reasons: string[] = [];
      if (network) reasons.push("uses the network");
      if (process) reasons.push("starts other programs");
      if (decodes) reasons.push("decodes text and runs it");
      // Nearly every older Python project has a setup.py that only calls setup():
      // low. One that starts programs or goes online is worth reading: medium.
      // One that can fetch something and run it, or runs decoded text, is high.
      const severity: Severity = decodes || (network && process) ? "high" : reasons.length > 0 ? "medium" : "low";
      emit({
        ...install,
        title: "setup.py runs when you install the project",
        severity,
        path,
        why: "`pip install .` and `pip install -e .` run this file as a program on your computer" + (reasons.length > 0 ? `, and it ${listWords(reasons)}.` : ". It does not start other programs or use the network."),
        fix: "Read setup.py before installing. It should do little more than call setup().",
      });
      return;
    }
    const doc = parseToml(text) as Json;
    const build = doc["build-system"] as Json | undefined;
    if (build && build["backend-path"] !== undefined) {
      emit({
        ...install,
        title: "Project supplies its own build backend",
        severity: "medium",
        path,
        excerpt: `build-backend = ${JSON.stringify(build["build-backend"] ?? "")}, backend-path = ${JSON.stringify(build["backend-path"])}`,
        why: "pip imports and runs the build program from inside this project, instead of an installed tool such as setuptools.",
        fix: "Read the module named there before installing.",
      });
    }
  },
};

const PYPI = new Set(["pypi.org", "files.pythonhosted.org", "pypi.python.org"]);
/** Indexes that honest projects add every day. Still listed, at low. */
const WELL_KNOWN_INDEX = new Set(["download.pytorch.org", "test.pypi.org", "pypi.nvidia.com", "data.pyg.org", "data.dgl.ai", "download.openmmlab.com", "pypi.anaconda.org"]);
const IP_HOST = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]{2,45}\])$/i;

function host(address: string): string | undefined {
  try {
    return new URL(address.trim()).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

type Emitter = (title: string, severity: Severity, excerpt: string, why: string, line?: number) => boolean;

function index(report: Emitter, setting: string, value: string, line?: number): boolean {
  const h = host(value);
  if (h !== undefined && PYPI.has(h) && value.trim().toLowerCase().startsWith("https:")) return true;
  if (h === undefined && !/^[a-z+]+:\/\//i.test(value.trim())) {
    return report("Packages are also looked up in a local folder", "medium", `${setting} ${value}`, "pip installs whatever package files sit in that folder, in preference to the public index.", line);
  }
  // Another index over https is how companies and machine-learning projects
  // ship their own builds: medium. Plain http or a bare IP address is not.
  const insecure = h === undefined || IP_HOST.test(h) || !value.trim().toLowerCase().startsWith("https:");
  const local = h === "localhost" || h === "127.0.0.1";
  return report(
    `Python packages come from ${h ?? "another address"}`,
    h !== undefined && (WELL_KNOWN_INDEX.has(h) || local) ? "low" : insecure ? "high" : "medium",
    `${setting} ${value}`,
    "pip takes packages from this server as well as, or instead of, the public index. For any name it serves, its copy can win." +
      (insecure && !local ? " The address is not an encrypted link to a named server, so what it serves can also be swapped in transit." : ""),
    line,
  );
}

/** A file on the public index itself, named by its full address: the same package pip would pick. */
const PYPI_FILE = "https://files.pythonhosted.org/packages/";
function fromPypi(requirement: string): boolean {
  const r = requirement.slice(0, 2000);
  const at = r.indexOf("://");
  if (at < 5 || r.indexOf("://", at + 3) >= 0) return false; // no address, or more than one
  const start = at - 5;
  return r.startsWith(PYPI_FILE, start) && (start === 0 || r[start - 1] === " " || r[start - 1] === "@" || r[start - 1] === "\t");
}

const direct = (report: Emitter, requirement: string, line?: number): boolean =>
  fromPypi(requirement)
    ? true
    : report("Requirement is fetched from an address, not the package index", "medium", requirement.slice(0, 300), "This package is whatever that address or repository serves when you install, and its build script runs on your computer.", line);

const IS_DIRECT = /^(-e\s+)?(git|hg|svn|bzr)\+|^(-e\s+)?https?:\/\/|\s@\s*(https?:|file:|git\+)/i;
const OPTION = /^(-i|--index-url|--extra-index-url|--trusted-host|-f|--find-links)(?:\s+|=)(\S+)/;
export const REQUIREMENT_PATTERNS: RegExp[] = [IS_DIRECT, OPTION, IP_HOST];

function requirements(text: string, report: Emitter): void {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].slice(0, 2000).trim();
    if (line === "" || line.startsWith("#")) continue;
    const option = OPTION.exec(line);
    let more = true;
    if (option) {
      const flag = option[1];
      if (flag === "--trusted-host") more = report("pip is told not to check one server's identity", "high", line, "Downloads from that server are accepted without verifying who is answering, so they can be swapped in transit.", i + 1);
      else more = index(report, flag, option[2], i + 1);
    } else if (IS_DIRECT.test(line)) more = direct(report, line, i + 1);
    if (!more) return;
  }
}

const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);

function uvSettings(uv: Json | undefined, report: Emitter): void {
  if (!uv || typeof uv !== "object") return;
  for (const key of ["index-url", "extra-index-url", "find-links"]) for (const v of listOf(uv[key])) if (typeof v === "string") index(report, key, v);
  for (const entry of listOf(uv.index)) if (typeof (entry as Json)?.url === "string") index(report, "index", (entry as Json).url);
  for (const v of listOf(uv["allow-insecure-host"])) if (typeof v === "string") report("uv is told not to check one server's identity", "high", `allow-insecure-host ${v}`, "Downloads from that server are accepted without verifying who is answering.");
  for (const [name, source] of Object.entries((uv.sources as Json) ?? {})) {
    const s = source as Json | null;
    const where = typeof s?.git === "string" ? s.git : typeof s?.url === "string" ? s.url : undefined;
    if (where !== undefined) direct(report, `${name} from ${where}`);
  }
}

export const pythonIndex: Rule = {
  id: "install/python-index",
  summary: "Python requirements that come from somewhere other than the public package index",
  match: (p) => {
    if (!notInstalled(p)) return false;
    const name = base(p).toLowerCase();
    return (
      /^(requirements|constraints)[^/]{0,60}\.(txt|in)$/.test(name) || (hasSegment(p, "requirements") && name.endsWith(".txt")) ||
      name === "pipfile" || name === "pyproject.toml" || name === "uv.toml" || name === "pip.conf" || name === "pip.ini"
    );
  },

  async check(file, emit) {
    const text = await file.text();
    const path = file.entry.path;
    const name = base(path).toLowerCase();
    const report: Emitter = (title, severity, excerpt, why, line) =>
      emit({ ...install, title, severity, path, line, excerpt, why, fix: "Check who runs that source before installing anything." });

    if (name.endsWith(".txt") || name.endsWith(".in")) return requirements(text, report);
    if (name === "pip.conf" || name === "pip.ini") {
      for (const kv of parseIni(text)) {
        const key = kv.key.toLowerCase();
        if (key === "trusted-host") report("pip is told not to check one server's identity", "high", `${kv.key} = ${kv.value}`, "Downloads from that server are accepted without verifying who is answering.", kv.line);
        else if (key === "index-url" || key === "extra-index-url" || key === "find-links") index(report, kv.key, kv.value, kv.line);
      }
      return;
    }
    const doc = parseToml(text) as Json;
    if (name === "uv.toml") return uvSettings(doc, report);
    if (name === "pipfile") {
      for (const source of listOf(doc.source)) {
        const s = source as Json | null;
        if (typeof s?.url === "string") index(report, "source", s.url);
        if (s?.verify_ssl === false) report("Pipenv is told not to check a server's identity", "high", `verify_ssl = false (${s.url ?? "?"})`, "Downloads from that server are accepted without verifying who is answering.");
      }
      for (const section of ["packages", "dev-packages"]) {
        for (const [pkg, spec] of Object.entries((doc[section] as Json) ?? {})) {
          const s = spec as Json | null;
          const where = typeof s?.git === "string" ? s.git : typeof s?.file === "string" ? s.file : undefined;
          if (where !== undefined) direct(report, `${pkg} from ${where}`);
        }
      }
      return;
    }
    // pyproject.toml
    uvSettings(doc.tool?.uv, report);
    for (const tool of ["poetry", "pdm"]) for (const s of listOf(doc.tool?.[tool]?.source)) if (typeof (s as Json)?.url === "string") index(report, `${tool} source`, (s as Json).url);
    const groups: unknown[] = [doc.project?.dependencies, doc["build-system"]?.requires, ...Object.values((doc.project?.["optional-dependencies"] as Json) ?? {})];
    for (const group of groups) for (const req of listOf(group)) if (typeof req === "string" && IS_DIRECT.test(req.slice(0, 2000))) direct(report, req);
  },
};
