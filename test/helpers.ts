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

export interface ZipOptions {
  /** Write every size and offset the zip64 way, with the zip64 directory records. */
  zip64?: boolean;
  /** With zip64: what the older directory record claims instead of "see the zip64 record". */
  classic?: { total: number; offset: number };
  /** With zip64: leave out the zip64 directory records. */
  dropZip64Records?: boolean;
}

function u64le(view: DataView, at: number, value: number): void {
  view.setBigUint64(at, BigInt(value), true);
}

/** Write a minimal zip (no encryption) for tests. */
export function makeZip(files: ZipSpec[], options: ZipOptions = {}): Uint8Array {
  const z = options.zip64 === true;
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const raw = enc.encode(f.data);
    const body = f.deflate ? new Uint8Array(deflateRawSync(raw)) : raw;
    const method = f.deflate ? 8 : 0;

    const loc = new Uint8Array(30 + name.length + (z ? 20 : 0));
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, z ? 45 : 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, z ? 0xffffffff : body.length, true);
    lv.setUint32(22, z ? 0xffffffff : raw.length, true);
    lv.setUint16(26, name.length, true);
    loc.set(name, 30);
    if (z) {
      lv.setUint16(28, 20, true);
      lv.setUint16(30 + name.length, 0x0001, true);
      lv.setUint16(32 + name.length, 16, true);
      u64le(lv, 34 + name.length, raw.length);
      u64le(lv, 42 + name.length, body.length);
    }

    const cen = new Uint8Array(46 + name.length + (z ? 32 : 0));
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | (z ? 45 : 20), true); // made on Unix
    cv.setUint16(6, z ? 45 : 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, z ? 0xffffffff : body.length, true);
    cv.setUint32(24, z ? 0xffffffff : raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(38, ((f.mode ?? 0o100644) << 16) >>> 0, true);
    cv.setUint32(42, z ? 0xffffffff : offset, true);
    cen.set(name, 46);
    if (z) {
      // An unrelated block first, so the reader has to walk the extra field.
      cv.setUint16(30, 32, true);
      cv.setUint16(46 + name.length, 0x7075, true);
      cv.setUint16(48 + name.length, 0, true);
      cv.setUint16(50 + name.length, 0x0001, true);
      cv.setUint16(52 + name.length, 24, true);
      u64le(cv, 54 + name.length, raw.length);
      u64le(cv, 62 + name.length, body.length);
      u64le(cv, 70 + name.length, offset);
    }

    locals.push(loc, body);
    centrals.push(cen);
    offset += loc.length + body.length;
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, z ? (options.classic?.total ?? 0xffff) : files.length, true);
  ev.setUint16(10, z ? (options.classic?.total ?? 0xffff) : files.length, true);
  ev.setUint32(12, z ? 0xffffffff : cdSize, true);
  ev.setUint32(16, z ? (options.classic?.offset ?? 0xffffffff) : offset, true);

  const records: Uint8Array[] = [];
  if (z && !options.dropZip64Records) {
    const end64 = new Uint8Array(56);
    const v = new DataView(end64.buffer);
    v.setUint32(0, 0x06064b50, true);
    u64le(v, 4, 44);
    v.setUint16(12, 45, true);
    v.setUint16(14, 45, true);
    u64le(v, 24, files.length);
    u64le(v, 32, files.length);
    u64le(v, 40, cdSize);
    u64le(v, 48, offset);
    const locator = new Uint8Array(20);
    const lv = new DataView(locator.buffer);
    lv.setUint32(0, 0x07064b50, true);
    u64le(lv, 8, offset + cdSize);
    lv.setUint32(16, 1, true);
    records.push(end64, locator);
  }

  const all = [...locals, ...centrals, ...records, eocd];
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
