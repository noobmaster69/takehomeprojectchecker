import { parse, type ParseError } from "jsonc-parser";
import { commandsOf, listWords, suspicion } from "../core/commands.ts";
import { capabilities, mount, privileged, runArgsAccess, type Access } from "../core/containers.ts";
import { lineCounter, under } from "../core/text.ts";
import type { FileCtx, Rule } from "../core/types.ts";

type Json = Record<string, any>;

const NESTED = /(^|\/)\.devcontainer\/[^/]+\/devcontainer\.json$/i;
export const DEVCONTAINER_PATTERNS: RegExp[] = [NESTED];

const isDevcontainer = (p: string): boolean =>
  under(p, ".devcontainer/devcontainer.json") || under(p, ".devcontainer.json") || NESTED.test(p);

async function read(file: FileCtx): Promise<{ doc: Json; lineOfKey(key: string): number | undefined }> {
  const text = await file.text();
  const errors: ParseError[] = [];
  const doc = parse(text, errors, { allowTrailingComma: true });
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("devcontainer.json is not a JSON object");
  const lineOf = lineCounter(text);
  return {
    doc,
    lineOfKey: (key) => {
      const i = text.indexOf(`"${key}"`);
      return i < 0 ? undefined : lineOf(i);
    },
  };
}

/** Dev container scripts normally live beside the definition. */
const OWN_FOLDERS = [".devcontainer"];

const REOPEN = "Do not choose “Reopen in Container” until you have read it.";

export const devcontainerHostCommand: Rule = {
  id: "container/devcontainer-host-command",
  summary: "Dev container command that runs on your own computer, not in the container",
  match: isDevcontainer,

  async check(file, emit) {
    const { doc, lineOfKey } = await read(file);
    for (const cmd of commandsOf(doc.initializeCommand)) {
      const reasons = suspicion(cmd, OWN_FOLDERS);
      emit({
        title: "Dev container runs a command on your own computer first",
        severity: reasons.length > 0 ? "critical" : "high",
        trigger: "open-editor",
        gate: "prompt",
        path: file.entry.path,
        line: lineOfKey("initializeCommand"),
        excerpt: cmd,
        why:
          "“initializeCommand” runs on your machine, outside the container, every time the container is built or started" +
          (reasons.length > 0 ? `, and it ${listWords(reasons)}.` : "."),
        fix: `Read the command. ${REOPEN}`,
      });
    }
  },
};

const LIFECYCLE = ["onCreateCommand", "updateContentCommand", "postCreateCommand", "postStartCommand", "postAttachCommand"];

export const devcontainerLifecycle: Rule = {
  id: "container/devcontainer-lifecycle",
  summary: "Dev container command that runs inside the container by itself",
  match: isDevcontainer,

  async check(file, emit) {
    const { doc, lineOfKey } = await read(file);
    for (const key of LIFECYCLE) {
      for (const cmd of commandsOf(doc[key])) {
        const reasons = suspicion(cmd, OWN_FOLDERS);
        emit({
          title: `Dev container runs “${key}” by itself`,
          // Nearly every dev container has setup commands, and they run in the container: low unless the command looks wrong.
          severity: reasons.length > 0 ? "high" : "low",
          trigger: "open-editor",
          gate: "prompt",
          path: file.entry.path,
          line: lineOfKey(key),
          excerpt: cmd,
          why:
            "This runs inside the container once it is created or started. The container can still reach the network and every folder it has been given" +
            (reasons.length > 0 ? `; the command ${listWords(reasons)}.` : "."),
          fix: `Read the command. ${REOPEN}`,
        });
      }
    }
  },
};

export const devcontainerHostAccess: Rule = {
  id: "container/devcontainer-host-access",
  summary: "Dev container that is given access to your own computer",
  match: isDevcontainer,

  async check(file, emit) {
    const { doc, lineOfKey } = await read(file);
    const found: [string, Access][] = [];
    const add = (key: string, list: Access[]) => found.push(...list.map((a): [string, Access] => [key, a]));

    if (doc.privileged === true) add("privileged", [privileged("privileged: true")]);
    add("capAdd", capabilities(doc.capAdd));
    add("runArgs", runArgsAccess(doc.runArgs));
    const mounts: unknown[] = Array.isArray(doc.mounts) ? doc.mounts : [];
    for (const m of mounts) {
      if (typeof m === "string") add("mounts", mount(m));
      else if (m && typeof m === "object" && typeof (m as Json).source === "string") {
        add("mounts", mount(`type=bind,source=${(m as Json).source}`, `${(m as Json).source} -> ${(m as Json).target ?? "?"}`));
      }
    }
    if (typeof doc.workspaceMount === "string") add("workspaceMount", mount(doc.workspaceMount));

    for (const [key, a] of found) {
      emit({
        title: a.title.replace(/^Container/, "Dev container"),
        severity: a.severity,
        trigger: "open-editor",
        gate: "prompt",
        path: file.entry.path,
        line: lineOfKey(key),
        excerpt: a.excerpt,
        why: a.why,
        fix: `Remove this from devcontainer.json, or do not use the container. ${REOPEN}`,
      });
    }
  },
};
