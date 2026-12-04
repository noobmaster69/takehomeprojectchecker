// Where in a project a file sits, and what that means for when it takes effect.
//
// A settings file is obeyed by the tool that is started in its folder. One at
// the top of the project takes effect when you do the obvious thing (open the
// folder, install, start an agent). One inside test data or an example takes
// effect only if you go and work in that sub-folder, which large honest
// projects never ask of you and which their test suites are full of.
import { base, decodeText } from "./text.ts";
import type { Tree } from "./types.ts";

/** Folder names that hold test data, examples and templates. */
const SIDE_WORD =
  /(^|[-_.])(tests?|testing|testdata|testcases?|fixtures?|specs?|e2e|mocks?|stubs?|samples?|examples?|demos?|templates?|benchmarks?|playgrounds?|baselines|snapshots)($|[-_.])/i;

/** Files at the top of a project that tell a person what to do with it. */
const INSTRUCTIONS = /^(readme|instructions?|setup|install|getting[-_ ]?started|contributing|assignment|challenge|task|todo|start[-_ ]?here)([-_. ].{0,40})?$/i;

export const PLACE_PATTERNS: RegExp[] = [SIDE_WORD, INSTRUCTIONS];

const roots = new WeakMap<Tree, string>();

/** The one folder every entry sits in (an archive that wraps a project), or "". */
export function rootOf(tree: Tree): string {
  let known = roots.get(tree);
  if (known === undefined) roots.set(tree, (known = findRoot(tree)));
  return known;
}

function findRoot(tree: Tree): string {
  let root: string | undefined;
  for (const e of tree.entries) {
    const slash = e.path.indexOf("/");
    const top = slash < 0 ? e.path : e.path.slice(0, slash);
    // A file at the very top means there is no wrapping folder.
    if (slash < 0 && e.kind !== "dir") return "";
    if (root === undefined) root = top;
    else if (root !== top) return "";
  }
  return root ?? "";
}

const inside = (path: string, root: string): string => (root !== "" && path.startsWith(root + "/") ? path.slice(root.length + 1) : path);

/**
 * If `path` is inside test data, an example or a template: the sub-folder a
 * tool would have to be started in for the file to take effect, relative to
 * the project root. Otherwise undefined.
 */
export function sideProject(path: string, root: string): string | undefined {
  const parts = inside(path, root).split("/");
  parts.pop();
  let side = -1;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length <= 60 && SIDE_WORD.test(parts[i])) {
      side = i;
      break;
    }
    // Tool folders (.claude, .vscode, .github) belong to the folder above them:
    // ".claude/skills/testing" is a skill of the project itself.
    if (parts[i].startsWith(".")) return undefined;
  }
  if (side < 0) return undefined;
  const tool = parts.findIndex((s, i) => i > side && s.startsWith("."));
  return (tool < 0 ? parts : parts.slice(0, tool)).join("/");
}

/** The text of the instructions at the top of the project, lower-cased. */
export async function rootInstructions(tree: Tree, root: string): Promise<string> {
  const out: string[] = [];
  for (const e of tree.entries) {
    if (out.length >= 8) break;
    const rel = inside(e.path, root);
    if (e.kind !== "file" || rel.includes("/") || rel.length > 80 || !INSTRUCTIONS.test(base(rel))) continue;
    try {
      out.push(decodeText(await tree.read(e.path, 64 * 1024)).toLowerCase());
    } catch {
      // unreadable instructions cannot send anyone anywhere
    }
  }
  return out.join("\n");
}

/** Do the project's own instructions send the reader into this sub-folder? */
export function mentions(instructions: string, dir: string): boolean {
  const d = dir.toLowerCase();
  if (d === "" || instructions === "") return false;
  if (d.includes("/")) return instructions.includes(d) || instructions.includes(d.replaceAll("/", "\\"));
  // A one-word folder ("tests") appears in prose everywhere ("run the tests").
  // Naming it as a folder, or as somewhere to go, does not.
  const asFolder = [
    `cd ${d}`, `cd ./${d}`, `cd "${d}`, `cd '${d}`, `cd .\\${d}`,
    `\`${d}\``, `\`${d}/`, `\`./${d}`, ` ${d}/`, `(${d}/`, `"${d}/`, `./${d}/`,
    `${d} folder`, `${d} directory`, `folder ${d}`, `directory ${d}`, `open ${d}`, `code ${d}`,
  ];
  return asFolder.some((s) => instructions.includes(s));
}
