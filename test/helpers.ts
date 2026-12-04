import { deflateRawSync } from "node:zlib";
import type { Entry, Tree } from "../src/core/types.ts";

type FileSpec = string | { link: string } | { text: string; mode: number } | { bytes: Uint8Array };

/** Build an in-memory Tree from a map of path -> content. Directories are inferred. */
export function memTree(files: Record<string, FileSpec>): Tree {
  const enc = new TextEncoder();
  const entries: Entry[] = [];
  const data = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  for (const [path, spec] of Object.entries(files)) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    if (typeof spec === "object" && "link" in spec) {
      entries.push({ path, kind: "symlink", size: 0, linkTarget: spec.link });
    } else {
      const bytes = typeof spec === "object" && "bytes" in spec ? spec.bytes : enc.encode(typeof spec === "string" ? spec : spec.text);
      data.set(path, bytes);
      entries.push({ path, kind: "file", size: bytes.length, mode: typeof spec === "object" && "mode" in spec ? spec.mode : 0o644 });
    }
  }
  for (const d of dirs) entries.push({ path: d, kind: "dir", size: 0 });
  entries.sort((a, b) => (a.path < b.path ? -1 : 1));
  return {
    source: "memory",
    entries,
    async read(path, maxBytes) {
      const b = data.get(path);
      if (!b) throw new Error(`not a regular file: ${path}`);
      return b.subarray(0, maxBytes);
    },
  };
}

export interface ZipSpec {
  name: string;
  data: string;
  /** Full st_mode, e.g. 0o100644 file, 0o120777 symlink. */
  mode?: number;
  deflate?: boolean;
}

/** Write a minimal zip (no zip64, no encryption) for tests. */
export function makeZip(files: ZipSpec[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const raw = enc.encode(f.data);
    const body = f.deflate ? new Uint8Array(deflateRawSync(raw)) : raw;
    const method = f.deflate ? 8 : 0;

    const loc = new Uint8Array(30 + name.length);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, name.length, true);
    loc.set(name, 30);

    const cen = new Uint8Array(46 + name.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | 20, true); // made on Unix
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(38, ((f.mode ?? 0o100644) << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    cen.set(name, 46);

    locals.push(loc, body);
    centrals.push(cen);
    offset += loc.length + body.length;
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const all = [...locals, ...centrals, eocd];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of all) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

/** Encode text as UTF-16 little-endian with a byte-order mark, as some Windows editors save it. */
export function utf16(text: string): Uint8Array {
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = 0xff;
  out[1] = 0xfe;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out[2 + i * 2] = c & 0xff;
    out[3 + i * 2] = c >> 8;
  }
  return out;
}
