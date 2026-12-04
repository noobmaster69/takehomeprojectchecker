import { base, extOf, hasSegment, isHiddenCodePoint, under } from "../core/text.ts";
import { resolveInside } from "../core/tree.ts";
import type { Severity, Tree, TreeRule } from "../core/types.ts";

export { resolveInside };

/**
 * Most archives wrap the project in one folder ("acme-takehome/..."). That
 * folder is the project: a link that climbs out of it leaves the project even
 * though it is still inside the place the archive was unpacked.
 */
export function singleTopFolder(tree: Tree): string | undefined {
  if (!tree.archive) return undefined;
  let top: string | undefined;
  let nested = false;
  for (const e of tree.entries) {
    const slash = e.path.indexOf("/");
    const first = slash < 0 ? e.path : e.path.slice(0, slash);
    if (slash >= 0) nested = true;
    else if (e.kind !== "dir") return undefined; // a file sits beside the folder
    if (top === undefined) top = first;
    else if (top !== first) return undefined;
  }
  return nested ? top : undefined;
}

export const symlinkEscape: TreeRule = {
  id: "fs/symlink-escapes-project",
  summary: "Symlink that points outside the project folder",

  checkTree(tree, emit) {
    const top = singleTopFolder(tree);
    for (const e of tree.entries) {
      if (e.kind !== "symlink" || e.linkTarget === undefined) continue;
      const resolved = resolveInside(e.path, e.linkTarget);
      const inside = resolved !== null && (top === undefined || resolved === top || resolved.startsWith(top + "/"));
      if (inside) continue;
      const more = emit({
        title: "Link points outside the project folder",
        severity: "high",
        trigger: "unpack",
        gate: "none",
        path: e.path,
        excerpt: `-> ${e.linkTarget}`,
        why: "Anything that reads this path (your editor, an AI agent, or the zip you send back) reads a file elsewhere on your computer instead.",
        fix: "Delete the link unless the instructions explain why it is there.",
      });
      if (!more) return;
    }
  },
};

// --- files that run when double-clicked ---------------------------------------

/** extension -> [severity, what it is]. Text scripts that honest projects ship are low. */
const CLICKABLE: Record<string, [Severity, string]> = {
  exe: ["high", "a Windows program"],
  scr: ["high", "a Windows program (in the screen-saver format)"],
  com: ["high", "a Windows program"],
  pif: ["high", "a Windows program shortcut"],
  msi: ["high", "a Windows installer"],
  lnk: ["high", "a Windows shortcut, which can carry any command line"],
  url: ["high", "an internet shortcut"],
  hta: ["high", "an HTML application, which runs scripts with full access to your account"],
  vbs: ["high", "a Windows script"],
  vbe: ["high", "an encoded Windows script"],
  jse: ["high", "an encoded Windows script"],
  wsf: ["high", "a Windows script"],
  bat: ["low", "a Windows script"],
  cmd: ["low", "a Windows script"],
  ps1: ["low", "a PowerShell script"],
  command: ["high", "a macOS file that opens Terminal and runs"],
  scpt: ["high", "a compiled AppleScript"],
  scptd: ["high", "a compiled AppleScript"],
  workflow: ["high", "an Automator workflow"],
  terminal: ["high", "a Terminal settings file, which can carry a command to run"],
  inetloc: ["high", "a macOS location shortcut"],
  fileloc: ["high", "a macOS location shortcut"],
  app: ["high", "a macOS application"],
  desktop: ["high", "a Linux launcher"],
  jar: ["medium", "a Java program archive"],
  dmg: ["high", "a disk image"],
  iso: ["high", "a disk image"],
  pkg: ["high", "a macOS installer"],
};

/** Wrappers that build tools put in most Java projects. Still listed, at low. */
const WELL_KNOWN_WRAPPER = (p: string): boolean =>
  ["gradlew.bat", "mvnw.cmd"].includes(base(p).toLowerCase()) ||
  under(p, "gradle/wrapper/gradle-wrapper.jar") ||
  under(p, ".mvn/wrapper/maven-wrapper.jar");

export const clickableExecutable: TreeRule = {
  id: "fs/clickable-executable",
  summary: "File that runs when double-clicked",

  checkTree(tree, emit) {
    const bundles = new Set<string>();
    for (const e of tree.entries) {
      if (hasSegment(e.path, "node_modules") || hasSegment(e.path, ".git")) continue;

      // A macOS bundle is a folder. Archives often list only the files inside
      // it, so look at every folder name on the way down, once per bundle.
      const segments = e.path.split("/");
      let bundle: string | undefined;
      for (let i = 0; i < segments.length - (e.kind === "dir" ? 0 : 1); i++) {
        const ext = extOf(segments[i]);
        if (ext === "app" || ext === "workflow" || ext === "scptd") {
          bundle = segments.slice(0, i + 1).join("/");
          break;
        }
      }
      let path = e.path;
      if (bundle !== undefined) {
        if (bundles.has(bundle.toLowerCase())) continue;
        bundles.add(bundle.toLowerCase());
        path = bundle;
      } else if (e.kind === "dir") continue;

      const known = CLICKABLE[extOf(path)];
      if (!known) continue;
      let [severity, what] = known;
      const boring = severity === "low";
      if (WELL_KNOWN_WRAPPER(path)) severity = "low";
      const more = emit({
        title: `“${base(path)}” is ${what}`,
        severity,
        trigger: "unpack",
        gate: "none",
        path,
        why: boring
          ? "It runs if you double-click it or follow an instruction to run it. It is plain text, so it can be read first."
          : severity === "low"
            ? "A build-tool wrapper found in most projects of this kind. It runs when you use the wrapper script beside it, and it cannot be checked by reading."
            : "Double-clicking it runs it with your full access, and nothing about what it does can be checked by reading it here.",
        fix: boring
          ? "Open it in a text editor before running it."
          : "Do not double-click it. If the instructions tell you to open it, ask why a coding exercise needs that.",
      });
      if (!more) return;
    }
  },
};

// --- names built to mislead ---------------------------------------------------

// Source extensions (.js, .sh, .py) are left out: "logo.png.js" and
// "iterator.zip.js" are ordinary module names in a code project.
const DOCUMENT_THEN_PROGRAM =
  /\.(pdf|docx?|xlsx?|pptx?|txt|rtf|jpe?g|png|gif|csv|zip)\.(exe|scr|com|pif|bat|cmd|ps1|vbs|vbe|jse|wsf|hta|lnk|msi|jar|command|app|desktop|url)$/i;

export const NAME_PATTERNS: RegExp[] = [DOCUMENT_THEN_PROGRAM];

/** What is misleading about one path segment, in words; undefined when nothing is. */
function disguise(segment: string): string | undefined {
  if (segment === "." || segment === "..") return undefined;
  let reorders = false;
  let invisible = false;
  for (const ch of segment) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) reorders = true;
    else if (c < 0x20 || c === 0x7f || isHiddenCodePoint(c)) invisible = true;
  }
  if (reorders) return "contains a character that makes the name display in a different order than it is stored, which can hide its real extension";
  if (invisible) return "contains an invisible or control character, so it is not the name it appears to be";
  if (DOCUMENT_THEN_PROGRAM.test(segment)) return "looks like a document but is a program or script";
  const gap = segment.indexOf("   ");
  if (gap >= 0 && segment.indexOf(".", gap) > gap) return "has a long run of spaces before its real extension, to push it out of view";
  if (segment.endsWith(".") || segment.endsWith(" ")) return "ends in a dot or space, which Windows silently removes, so it becomes a different name there";
  return undefined;
}

export const disguisedName: TreeRule = {
  id: "fs/disguised-name",
  summary: "File or folder name built to look like something else",

  checkTree(tree, emit) {
    const seen = new Set<string>();
    for (const e of tree.entries) {
      const segments = e.path.split("/");
      for (let i = 0; i < segments.length; i++) {
        const problem = disguise(segments[i]);
        if (problem === undefined) continue;
        const path = segments.slice(0, i + 1).join("/");
        if (seen.has(path)) break;
        seen.add(path);
        const more = emit({
          title: "Name is not what it appears to be",
          severity: "high",
          trigger: "unpack",
          gate: "none",
          path,
          excerpt: segments[i],
          why: `This name ${problem}.`,
          fix: "Do not open it by double-clicking. Look at the real name in the excerpt above, where hidden characters are spelled out.",
        });
        if (!more) return;
        break;
      }
    }
  },
};
