import { capabilities, hostNamespace, mount, privileged, type Access } from "../core/containers.ts";
import { isDependencyFolder } from "../core/files.ts";
import { rootOf } from "../core/place.ts";
import { base, eachLine, lineCounter } from "../core/text.ts";
import type { Rule } from "../core/types.ts";
import { readYaml } from "../core/yaml.ts";

type Json = Record<string, any>;

const COMPOSE_NAME = /^(docker-)?compose[^/]{0,60}\.ya?ml$/i;
const LINE_FLAG = /^(privileged|pid|network_mode|ipc|userns_mode)[ \t]{0,8}:[ \t]{0,8}["']?(true|host)\b/i;
const LINE_ITEM = /^(?:-|source[ \t]{0,8}:)[ \t]{0,8}["']?([^"'#\n]{1,400})/i;
export const COMPOSE_PATTERNS: RegExp[] = [COMPOSE_NAME, LINE_FLAG, LINE_ITEM];
const FIX = "Remove this from the compose file before running `docker compose up`, or run the project without its containers.";

/**
 * For a file this checker cannot parse. Docker's own parser accepts some files
 * that a strict one refuses, so "could not read it" must not be the whole
 * answer: the lines themselves still say what is handed to a container.
 */
function fromLines(text: string): { access: Access; line: number }[] {
  const out: { access: Access; line: number }[] = [];
  eachLine(text, (raw, line) => {
    const t = raw.trim();
    const flag = LINE_FLAG.exec(t);
    if (flag) {
      const key = flag[1].toLowerCase();
      const value = flag[2].toLowerCase();
      if (key === "privileged" && value === "true") out.push({ access: privileged("privileged: true"), line });
      else if (key !== "privileged" && value === "host") out.push({ access: hostNamespace(key === "network_mode" ? "network" : key === "userns_mode" ? "userns" : key, `${key}: host`), line });
    }
    const item = LINE_ITEM.exec(t);
    if (item) {
      const spec = item[1].trim();
      for (const access of t.startsWith("-") ? mount(spec) : mount(`type=bind,source=${spec}`, spec)) out.push({ access, line });
    }
    return out.length < 200;
  });
  return out;
}

export const composeHostAccess: Rule = {
  id: "container/compose-host-access",
  summary: "Compose service that is given access to your own computer",
  match: (p) => COMPOSE_NAME.test(base(p)) && !isDependencyFolder(p),

  async check(file, emit) {
    const text = await file.text();
    let doc: Json | null;
    try {
      doc = readYaml(text) as Json | null;
      if (doc === null || typeof doc !== "object") throw new Error("compose file is not a YAML mapping");
    } catch (err) {
      for (const { access, line } of fromLines(text)) {
        emit({
          title: `Compose file: ${access.title.replace(/^Container /, "container ")}`,
          severity: access.severity,
          trigger: "container",
          gate: "none",
          path: file.entry.path,
          line,
          excerpt: access.excerpt,
          why: access.why + " This file could not be parsed, so this was read off the line itself.",
          fix: FIX,
        });
      }
      // The engine reports the file as one it could not analyse.
      throw err;
    }
    const services = doc.services;
    if (!services || typeof services !== "object") return;
    const lineOf = lineCounter(text);
    // Relative mounts are followed from this file's folder.
    const place = { path: file.entry.path, root: rootOf(file.tree) };

    for (const [name, def] of Object.entries(services as Json)) {
      const s = def as Json | null;
      if (!s || typeof s !== "object") continue;
      const found: Access[] = [];

      if (s.privileged === true) found.push(privileged("privileged: true"));
      for (const [key, kind] of [["pid", "pid"], ["network_mode", "network"], ["ipc", "ipc"], ["userns_mode", "userns"]] as const) {
        if (typeof s[key] === "string" && s[key].toLowerCase() === "host") found.push(hostNamespace(kind, `${key}: host`));
      }
      found.push(...capabilities(s.cap_add));
      for (const v of Array.isArray(s.volumes) ? s.volumes : []) {
        if (typeof v === "string") found.push(...mount(v, undefined, place));
        else if (v && typeof v === "object" && typeof v.source === "string" && (v.type === undefined || v.type === "bind")) {
          found.push(...mount(`type=bind,source=${v.source}`, `${v.source} -> ${v.target ?? "?"}`, place));
        }
      }

      const at = text.indexOf(`${name}:`);
      for (const a of found) {
        const more = emit({
          title: `Service “${name}”: ${a.title.replace(/^Container /, "container ")}`,
          severity: a.severity,
          trigger: "container",
          gate: "none",
          path: file.entry.path,
          line: at < 0 ? undefined : lineOf(at),
          excerpt: a.excerpt,
          why: a.why,
          fix: FIX,
        });
        if (!more) return;
      }
    }
  },
};
