// Checks that need facts only the archive reader has (guide Step 15).
// They do nothing for a folder on disk, where `tree.archive` is absent.
import { printable } from "../core/text.ts";
import type { TreeRule } from "../core/types.ts";

const FIX_UNPACK = "Do not unpack this archive. Ask for the exercise as a repository link instead.";

export const archiveUnsafePath: TreeRule = {
  id: "fs/archive-unsafe-path",
  summary: "Archive entry whose name leaves the folder you unpack into, or that tools read differently",

  checkTree(tree, emit) {
    if (!tree.archive) return;
    interface Kind {
      title: string;
      why: string;
      first?: string;
      count: number;
    }
    const kinds: Record<string, Kind> = {
      climb: {
        title: "Archive entry climbs out of the folder you unpack into",
        why: "The name contains “..”, so an unpacking tool that does not check writes the file outside the folder you chose, for example over a shell startup file.",
        count: 0,
      },
      absolute: {
        title: "Archive entry has an absolute path",
        why: "The name is a full path, so an unpacking tool that does not check writes the file to that exact place on your disk.",
        count: 0,
      },
      nul: {
        title: "Archive entry name contains a NUL byte",
        why: "Tools disagree on where such a name ends, so the file one tool lists is not the file another one writes.",
        count: 0,
      },
      backslash: {
        title: "Archive entry names use backslashes",
        why: "Windows treats a backslash as a folder separator; other systems treat it as part of the file name. This checker read each such name as one file, so settings files inside those paths were not checked.",
        count: 0,
      },
    };
    for (const e of tree.archive.entries) {
      const n = e.rawName;
      const hit = (k: Kind) => {
        k.first ??= n;
        k.count++;
      };
      if (n.includes("\0")) hit(kinds.nul);
      if (n.startsWith("/") || n.startsWith("\\") || /^[A-Za-z]:/.test(n)) hit(kinds.absolute);
      else if (n.split(/[\\/]/).includes("..")) hit(kinds.climb);
      else if (n.includes("\\")) hit(kinds.backslash);
    }
    for (const k of Object.values(kinds)) {
      if (k.first === undefined) continue;
      emit({
        title: k.title,
        severity: "critical",
        trigger: "unpack",
        gate: "none",
        path: k.first,
        excerpt: k.count > 1 ? `${printable(k.first, 120)}   (and ${k.count - 1} more like it)` : k.first,
        why: k.why,
        fix: FIX_UNPACK,
      });
    }
  },
};

export const archiveDuplicateName: TreeRule = {
  id: "fs/archive-duplicate-name",
  summary: "Archive that holds the same file name more than once",

  checkTree(tree, emit) {
    if (!tree.archive) return;
    const exact = new Map<string, number>();
    const folded = new Map<string, Set<string>>();
    for (const e of tree.archive.entries) {
      if (e.kind === "dir") continue;
      exact.set(e.path, (exact.get(e.path) ?? 0) + 1);
      const key = e.path.normalize("NFC").toLowerCase();
      const set = folded.get(key);
      if (set) set.add(e.path);
      else folded.set(key, new Set([e.path]));
    }
    for (const [path, n] of exact) {
      if (n < 2) continue;
      const more = emit({
        title: "Archive holds two files with the same name",
        severity: "high",
        trigger: "unpack",
        gate: "none",
        path,
        excerpt: `${n} copies`,
        why: "Unpacking tools disagree on which copy wins, so the file you end up with may not be the copy this report read (the last one).",
        fix: "Unpack it somewhere disposable and run the command-line checker on the folder you actually got.",
      });
      if (!more) return;
    }
    for (const names of folded.values()) {
      if (names.size < 2) continue;
      const list = [...names];
      const more = emit({
        title: "Archive holds names that differ only by capital letters or accent encoding",
        severity: "medium",
        trigger: "unpack",
        gate: "none",
        path: list[0],
        excerpt: list.slice(0, 4).map((n) => printable(n, 70)).join("  |  "),
        why: "macOS and Windows treat these as one file, so one silently overwrites the other when you unpack. Both copies were checked here.",
        fix: "Compare the copies before trusting either.",
      });
      if (!more) return;
    }
  },
};

export const archiveHeaderMismatch: TreeRule = {
  id: "fs/archive-header-mismatch",
  summary: "Zip entry whose own header disagrees with the archive's directory",

  checkTree(tree, emit) {
    for (const e of tree.archive?.entries ?? []) {
      if (e.mismatch === undefined) continue;
      const more = emit({
        title: "Archive entry is described two different ways",
        severity: "high",
        trigger: "unpack",
        gate: "none",
        path: e.path,
        excerpt: e.mismatch,
        why: "A zip describes each file twice. Here the two descriptions disagree, so different tools see different files; that is a way to show a scanner one thing and your unpacker another.",
        fix: FIX_UNPACK,
      });
      if (!more) return;
    }
  },
};

const MB = 1024 * 1024;

export const archiveBomb: TreeRule = {
  id: "fs/archive-bomb",
  summary: "Archive that expands to far more than its size",

  checkTree(tree, emit) {
    if (!tree.archive) return;
    let total = 0;
    for (const e of tree.archive.entries) {
      total += e.statedSize;
      // Small files of repeated text compress this well honestly; large ones do not.
      if (e.statedSize >= 10 * MB && e.statedSize > 100 * Math.max(1, e.compressedSize)) {
        const more = emit({
          title: "Archive entry expands to more than 100 times its size",
          severity: "medium",
          trigger: "unpack",
          gate: "none",
          path: e.path,
          excerpt: `${(e.compressedSize / 1024).toFixed(0)} kB packed, ${(e.statedSize / MB).toFixed(0)} MB unpacked`,
          why: "Files like this are used to fill a disk or stall the tool that unpacks them.",
          fix: "Unpack on a disk with room to spare, or skip this file.",
        });
        if (!more) break;
      }
    }
    if (total > 2048 * MB) {
      emit({
        title: "Archive says it unpacks to more than 2 GB",
        severity: "medium",
        trigger: "unpack",
        gate: "none",
        path: "",
        excerpt: `${(total / MB / 1024).toFixed(1)} GB in ${tree.archive.entries.length} entries`,
        why: "That is far more than a coding exercise needs, and the sizes are whatever the sender wrote: the real total can be larger.",
        fix: "Check you have the disk space before unpacking.",
      });
    }
  },
};
