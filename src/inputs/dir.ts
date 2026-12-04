import { constants } from "node:fs";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import type { Entry, Tree } from "../core/types.ts";

export interface DirLimits {
  maxEntries: number;
}

/** Build a Tree from a folder on disk. Node only. Never follows a symlink. */
export async function dirTree(root: string, limits: DirLimits = { maxEntries: 200_000 }): Promise<Tree> {
  const entries: Entry[] = [];

  async function walk(rel: string): Promise<void> {
    const abs = rel ? join(root, rel) : root;
    // withFileTypes reports the entry itself (lstat semantics): a symlink to a
    // directory is reported as a symlink, so we never descend through one.
    const dirents = await readdir(abs, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      if (entries.length >= limits.maxEntries) {
        throw new Error(`more than ${limits.maxEntries} entries; refusing to continue`);
      }
      const path = rel ? `${rel}/${d.name}` : d.name;
      const full = join(root, path);
      if (d.isSymbolicLink()) {
        entries.push({ path, kind: "symlink", size: 0, linkTarget: await readlink(full) });
      } else if (d.isDirectory()) {
        entries.push({ path, kind: "dir", size: 0 });
        await walk(path);
      } else if (d.isFile()) {
        const st = await lstat(full);
        entries.push({ path, kind: "file", size: st.size, mode: st.mode & 0o7777 });
      } else {
        entries.push({ path, kind: "other", size: 0 }); // fifo, socket, device
      }
    }
  }

  await walk("");
  const known = new Map(entries.map((e) => [e.path, e]));

  return {
    source: root,
    entries,
    async read(path, maxBytes) {
      const entry = known.get(path);
      if (!entry || entry.kind !== "file") throw new Error(`not a regular file: ${path}`);
      // O_NOFOLLOW: if the file was swapped for a symlink after the walk, fail.
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      const handle = await open(join(root, path), flags);
      try {
        const buf = new Uint8Array(Math.min(entry.size, maxBytes));
        let got = 0;
        while (got < buf.length) {
          const { bytesRead } = await handle.read(buf, got, buf.length - got, got);
          if (bytesRead === 0) break;
          got += bytesRead;
        }
        return buf.subarray(0, got);
      } finally {
        await handle.close();
      }
    },
  };
}
