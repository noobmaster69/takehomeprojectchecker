import type { TreeRule } from "../core/types.ts";

/**
 * Resolve a link target against the folder that holds the link.
 * Returns the resolved path inside the project, or null if it leaves the project.
 * Pure string work: nothing on disk is touched.
 */
export function resolveInside(linkPath: string, target: string): string | null {
  if (target.startsWith("/") || target.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(target)) return null;
  const parts = linkPath.split("/").slice(0, -1);
  for (const segment of target.split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(segment);
  }
  return parts.join("/");
}

export const symlinkEscape: TreeRule = {
  id: "fs/symlink-escapes-project",
  summary: "Symlink that points outside the project folder",

  checkTree(tree, emit) {
    for (const e of tree.entries) {
      if (e.kind !== "symlink" || e.linkTarget === undefined) continue;
      if (resolveInside(e.path, e.linkTarget) !== null) continue;
      emit({
        title: "Link points outside the project folder",
        severity: "high",
        trigger: "unpack",
        gate: "none",
        path: e.path,
        excerpt: `-> ${e.linkTarget}`,
        why: "Anything that reads this path (your editor, an AI agent, or the zip you send back) reads a file elsewhere on your computer instead.",
        fix: "Delete the link unless the instructions explain why it is there.",
      });
    }
  },
};
