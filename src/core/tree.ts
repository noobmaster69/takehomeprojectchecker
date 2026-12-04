import type { Tree } from "./types.ts";

/**
 * Resolve `target` against the folder that holds `fromPath`.
 * Returns the resolved path inside the project, or null if it leaves the project.
 * Pure string work: nothing on disk is touched.
 */
export function resolveInside(fromPath: string, target: string): string | null {
  if (target.startsWith("/") || target.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(target)) return null;
  const parts = fromPath.split("/").slice(0, -1);
  for (const segment of target.split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(segment);
  }
  return parts.join("/");
}

const cache = new WeakMap<Tree, Set<string>>();

/** Every entry path and every folder on the way to one, lower-cased. Built once per tree. */
function pathSet(tree: Tree): Set<string> {
  let set = cache.get(tree);
  if (set) return set;
  set = new Set<string>();
  for (const e of tree.entries) {
    let p = e.path.toLowerCase();
    // Walk up until a folder that is already known: each folder is added once.
    while (p !== "" && !set.has(p)) {
      set.add(p);
      const slash = p.lastIndexOf("/");
      p = slash < 0 ? "" : p.slice(0, slash);
    }
  }
  cache.set(tree, set);
  return set;
}

/** Is there a file or folder at this path? Ignores case, as macOS and Windows do. */
export const exists = (tree: Tree, path: string): boolean => pathSet(tree).has(path.toLowerCase());
