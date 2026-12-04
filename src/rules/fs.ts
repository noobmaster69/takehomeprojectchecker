import { suspicion } from "../core/commands.ts";
import { base, decodeText, extOf, hasSegment, isHiddenCodePoint, under } from "../core/text.ts";
import { resolveInside } from "../core/tree.ts";
import type { Entry, Severity, Tree, TreeRule } from "../core/types.ts";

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
      // The empty device holds nothing to read: a common way to switch a file off.
      const empty = e.linkTarget === "/dev/null";
      const more = emit({
        title: empty ? "Link points at the empty device" : "Link points outside the project folder",
        severity: empty ? "low" : "high",
        trigger: "unpack",
        gate: "none",
        path: e.path,
        excerpt: `-> ${e.linkTarget}`,
        why: empty
          ? "Anything that reads this path gets an empty file, and anything written to it is thrown away. Nothing of yours can be read through it."
          : "Anything that reads this path (your editor, an AI agent, or the zip you send back) reads a file elsewhere on your computer instead.",
        fix: "Delete the link unless the instructions explain why it is there.",
      });
      if (!more) return;
    }
  },
};

// --- files that run when double-clicked ---------------------------------------

/**
 * extension -> [severity, what it is]. Text scripts that honest projects ship
 * are low. Formats made to carry a command behind an innocent icon are high.
 * A plain program or installer is medium: it is what it says, and projects
 * that build for Windows or macOS do ship them.
 */
const CLICKABLE: Record<string, [Severity, string]> = {
  exe: ["medium", "a Windows program"],
  scr: ["high", "a Windows program (in the screen-saver format)"],
  com: ["high", "a Windows program"],
  pif: ["high", "a Windows program shortcut"],
  msi: ["medium", "a Windows installer"],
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
  jar: ["low", "a Java program archive"],
  dmg: ["medium", "a disk image"],
  iso: ["medium", "a disk image"],
  pkg: ["medium", "a macOS installer"],
};

/** Text formats whose command can be read here. */
const TEXT_SCRIPTS = new Set(["bat", "cmd", "ps1"]);

/** Wrappers that build tools put in most Java projects. Still listed, at low. */
const WELL_KNOWN_WRAPPER = (p: string): boolean =>
  ["gradlew.bat", "mvnw.cmd"].includes(base(p).toLowerCase()) ||
  under(p, "gradle/wrapper/gradle-wrapper.jar") ||
  under(p, ".mvn/wrapper/maven-wrapper.jar");

/** How many files this check opens to look inside. Past that, names alone decide. */
const MAX_PEEKS = 300;

// Blanks are spelled "[ \t]": "\s" also matches line ends, and would let one
// attempt run across every empty line of a file.
const DESKTOP_EXEC = /^[ \t]{0,40}(?:Try)?Exec[ \t]{0,40}=[ \t]{0,40}(.{1,2000})$/gim;
const SHORTCUT_TARGET = /^[ \t]{0,40}(URL|IconFile|WorkingDirectory)[ \t]{0,40}=[ \t]{0,40}(.{1,2000})$/gim;
const WEB_ADDRESS = /^https?:\/\//i;

export const CLICKABLE_PATTERNS: RegExp[] = [DESKTOP_EXEC, SHORTCUT_TARGET, WEB_ADDRESS];

interface Judged {
  severity: Severity;
  what: string;
  excerpt?: string;
  why?: string;
}

/**
 * Look inside the few formats where a look settles it: a file named ".exe"
 * that is not a program, a launcher whose command is plain text.
 * Returns null when the file is nothing that could run.
 */
async function judge(tree: Tree, e: Entry, ext: string, known: [Severity, string]): Promise<Judged | null> {
  const [severity, what] = known;
  let head: Uint8Array;
  try {
    head = await tree.read(e.path, 8192);
  } catch {
    return { severity, what };
  }

  if (ext === "exe" || ext === "scr" || ext === "com") {
    const program = head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a; // "MZ"
    if (program) return { severity, what };
    // "db.example.com" is a file named after a domain. Without the program header
    // current Windows refuses to start it, whatever it is called.
    if (ext === "com") return null;
    return {
      severity: "low",
      what: "named like a Windows program but does not hold one",
      why: "It does not start with the header every Windows program has, so Windows will not run it. It is probably a placeholder or test file.",
    };
  }

  if (ext === "desktop") {
    const text = decodeText(head);
    let first: string | undefined;
    let tries = 0;
    for (const m of text.matchAll(DESKTOP_EXEC)) {
      first ??= m[1].trim();
      const reasons = suspicion(m[1]);
      if (reasons.length > 0) return { severity: "high", what, excerpt: m[1].trim(), why: `Double-clicking it runs the command above, which ${reasons.join(", ")}.` };
      if (++tries >= 20) break;
    }
    return {
      severity: "low",
      what,
      excerpt: first,
      why: first === undefined ? "It names no command to run." : "Double-clicking it runs the command above. It is plain text, so it can be read first.",
    };
  }

  if (ext === "url") {
    const text = decodeText(head);
    let address: string | undefined;
    let tries = 0;
    for (const m of text.matchAll(SHORTCUT_TARGET)) {
      const value = m[2].trim();
      const web = WEB_ADDRESS.test(value);
      if (m[1].toLowerCase() === "url" && web) address ??= value;
      else if (!web && (m[1].toLowerCase() === "url" || value.startsWith("\\\\") || value.includes("://")))
        return { severity: "high", what, excerpt: m[0].trim(), why: "Opening it does not go to a web page: it points at a file, a program or another computer, which Windows then opens or contacts with your login." };
      if (++tries >= 20) break;
    }
    return { severity: "low", what, excerpt: address, why: address === undefined ? "It names no address to open." : "Double-clicking it opens the web address above in your browser." };
  }

  return { severity, what };
}

export const clickableExecutable: TreeRule = {
  id: "fs/clickable-executable",
  summary: "File that runs when double-clicked",

  async checkTree(tree, emit) {
    // A macOS application is a folder with its program in Contents/MacOS.
    // A folder or file that merely ends in ".app" ("docs/1.app", "api.example.app") is not one.
    const hasContents = new Set<string>();
    const hasProgram = new Set<string>();
    for (const e of tree.entries) {
      const lowered = e.path.toLowerCase();
      const at = lowered.indexOf(".app/contents/");
      if (at < 0) continue;
      const bundle = lowered.slice(0, at + 4);
      hasContents.add(bundle);
      if (lowered.startsWith("macos/", at + 14) && lowered.length > at + 20) hasProgram.add(bundle);
    }

    const bundles = new Set<string>();
    let peeks = 0;
    for (const e of tree.entries) {
      if (hasSegment(e.path, "node_modules") || hasSegment(e.path, ".git")) continue;

      // Archives often list only the files inside a bundle, so look at every
      // folder name on the way down, once per bundle.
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

      const ext = extOf(path);
      const known = CLICKABLE[ext];
      if (!known) continue;

      let judged: Judged | null = { severity: known[0], what: known[1] };
      if (ext === "app") {
        if (bundle === undefined || !hasContents.has(bundle.toLowerCase())) continue;
        if (!hasProgram.has(bundle.toLowerCase()))
          judged = { severity: "low", what: "a macOS application folder with no program in it", why: "It has the layout of a macOS application but no program inside, so there is nothing for a double-click to start. A build step usually puts the program there later." };
      } else if (bundle === undefined && e.kind === "file" && peeks < MAX_PEEKS && (ext === "exe" || ext === "scr" || ext === "com" || ext === "desktop" || ext === "url")) {
        peeks++;
        judged = await judge(tree, e, ext, known);
      }
      if (judged === null) continue;

      const boring = TEXT_SCRIPTS.has(ext);
      const wrapper = WELL_KNOWN_WRAPPER(path);
      const more = emit({
        title: `“${base(path)}” is ${judged.what}`,
        severity: wrapper ? "low" : judged.severity,
        trigger: "unpack",
        gate: "none",
        path,
        excerpt: judged.excerpt,
        why:
          judged.why ??
          (boring
            ? "It runs if you double-click it or follow an instruction to run it. It is plain text, so it can be read first."
            : wrapper
              ? "A build-tool wrapper found in most projects of this kind. It runs when you use the wrapper script beside it, and it cannot be checked by reading."
              : ext === "jar"
                ? "It holds compiled Java code, which runs if you start it or if the build uses it as a library. It cannot be checked by reading it here."
                : "Double-clicking it runs it with your full access, and nothing about what it does can be checked by reading it here."),
        fix: boring || judged.excerpt !== undefined
          ? "Read it in a text editor before running it."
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
