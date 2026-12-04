import { capabilities, hostNamespace, mount, privileged, type Access } from "../core/containers.ts";
import { isDependencyFolder } from "../core/files.ts";
import { rootOf } from "../core/place.ts";
import { base, lineCounter } from "../core/text.ts";
import type { Rule } from "../core/types.ts";
import { readYaml } from "../core/yaml.ts";

type Json = Record<string, any>;

const COMPOSE_NAME = /^(docker-)?compose[^/]{0,60}\.ya?ml$/i;
export const COMPOSE_PATTERNS: RegExp[] = [COMPOSE_NAME];

export const composeHostAccess: Rule = {
  id: "container/compose-host-access",
  summary: "Compose service that is given access to your own computer",
  match: (p) => COMPOSE_NAME.test(base(p)) && !isDependencyFolder(p),

  async check(file, emit) {
    const text = await file.text();
    const doc = readYaml(text) as Json | null;
    if (doc === null || typeof doc !== "object") throw new Error("compose file is not a YAML mapping");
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
          fix: "Remove this from the compose file before running `docker compose up`, or run the project without its containers.",
        });
        if (!more) return;
      }
    }
  },
};
