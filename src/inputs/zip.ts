import type { ArchiveEntry, Entry, Tree } from "../core/types.ts";

const SIG_EOCD = 0x06054b50; // end of central directory
const SIG_CEN = 0x02014b50; // central directory file header
const SIG_LOC = 0x04034b50; // local file header

interface ZipEntry extends Entry {
  rawName: string;
  method: number;
  compSize: number;
  locOffset: number;
  encrypted: boolean;
}

export interface ZipLimits {
  maxEntries: number;
}

/**
 * Read a zip archive held in memory and expose it as a Tree.
 * Nothing is ever written to disk. Uses only DataView and DecompressionStream,
 * so the same file runs in a browser, a Web Worker and Node.
 */
export async function zipTree(
  buf: Uint8Array,
  source: string,
  limits: ZipLimits = { maxEntries: 100_000 },
): Promise<Tree> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // The directory of a zip lives at the end. Scan backwards for its signature;
  // it can be followed by a comment of up to 65,535 bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (dv.getUint32(i, true) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip file: no end-of-central-directory record");

  const total = dv.getUint16(eocd + 10, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (total === 0xffff || cdOffset === 0xffffffff) throw new Error("zip64 archives are not supported yet");
  if (total > limits.maxEntries) throw new Error(`archive has ${total} entries; limit is ${limits.maxEntries}`);

  const utf8 = new TextDecoder("utf-8");
  const entries: ZipEntry[] = [];
  let p = cdOffset;
  for (let n = 0; n < total; n++) {
    if (p + 46 > buf.length || dv.getUint32(p, true) !== SIG_CEN) throw new Error("corrupt zip central directory");
    const madeBy = dv.getUint16(p + 4, true);
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const externalAttrs = dv.getUint32(p + 38, true);
    const locOffset = dv.getUint32(p + 42, true);
    const rawName = utf8.decode(buf.subarray(p + 46, p + 46 + nameLen));

    // Archives made on Unix keep st_mode in the top 16 bits of the external attributes.
    const unixMode = madeBy >> 8 === 3 ? externalAttrs >>> 16 : undefined;
    const fileType = unixMode === undefined ? 0 : unixMode & 0o170000;
    const kind: Entry["kind"] =
      fileType === 0o120000 ? "symlink" : rawName.endsWith("/") || fileType === 0o040000 ? "dir" : "file";

    entries.push({
      rawName,
      path: stripTrailingSlashes(rawName), // keep "..", leading "/", backslashes: a rule reports them
      kind,
      size,
      mode: unixMode === undefined ? undefined : unixMode & 0o7777,
      method,
      compSize,
      locOffset,
      encrypted: (flags & 1) === 1,
    });
    p += 46 + nameLen + extraLen + commentLen;
  }

  // If a name appears twice, extraction tools disagree on which copy wins.
  // We read the last one; a tree rule reports the duplicate.
  const byPath = new Map<string, ZipEntry>();
  const archive: ArchiveEntry[] = [];
  for (const e of entries) {
    archive.push({
      rawName: e.rawName,
      path: e.path,
      kind: e.kind,
      compressedSize: e.compSize,
      statedSize: e.size,
      duplicate: byPath.has(e.path),
      mismatch: localHeaderMismatch(e),
    });
    byPath.set(e.path, e);
  }

  /**
   * Each entry also carries its own header in front of its data. Extraction
   * tools trust the directory; some scanners and some streaming unpackers
   * trust this one. Where the two disagree, different tools see different files.
   */
  function localHeaderMismatch(e: ZipEntry): string | undefined {
    const loc = e.locOffset;
    if (loc + 30 > buf.length || dv.getUint32(loc, true) !== SIG_LOC) return "its own header is missing or corrupt";
    const flags = dv.getUint16(loc + 6, true);
    const nameLen = dv.getUint16(loc + 26, true);
    const localName = utf8.decode(buf.subarray(loc + 30, loc + 30 + nameLen));
    if (localName !== e.rawName) return `the entry's own header names it "${localName.slice(0, 120)}"`;
    if (dv.getUint16(loc + 8, true) !== e.method) return "the two headers give different compression methods";
    // With flag bit 3 the sizes follow the data and the header holds zeros.
    if ((flags & 8) === 0) {
      if (dv.getUint32(loc + 18, true) !== e.compSize || dv.getUint32(loc + 22, true) !== e.size) {
        return "the two headers give different sizes";
      }
    }
    return undefined;
  }

  async function readEntry(e: ZipEntry, maxBytes: number): Promise<Uint8Array> {
    if (e.encrypted) throw new Error("entry is password-protected");
    if (e.compSize === 0xffffffff || e.locOffset === 0xffffffff) throw new Error("zip64 entries are not supported yet");
    const loc = e.locOffset;
    if (loc + 30 > buf.length || dv.getUint32(loc, true) !== SIG_LOC) throw new Error("corrupt zip local header");
    const start = loc + 30 + dv.getUint16(loc + 26, true) + dv.getUint16(loc + 28, true);
    const data = buf.subarray(start, start + e.compSize);
    if (e.method === 0) return data.subarray(0, maxBytes); // stored
    if (e.method === 8) return inflateRaw(data, maxBytes); // deflate
    throw new Error(`unsupported zip compression method ${e.method}`);
  }

  // A symlink's "content" is its target path.
  for (const e of entries) {
    if (e.kind === "symlink") {
      try {
        e.linkTarget = utf8.decode(await readEntry(e, 4096));
      } catch {
        e.linkTarget = "(unreadable)";
      }
    }
  }

  return {
    source,
    entries,
    archive: { format: "zip", entries: archive },
    async read(path, maxBytes) {
      const e = byPath.get(path);
      if (!e || e.kind !== "file") throw new Error(`not a regular file: ${path}`);
      return readEntry(e, maxBytes);
    },
  };
}

/** Drop trailing "/" without a pattern (a name of 65,535 slashes must not be slow). */
function stripTrailingSlashes(name: string): string {
  let end = name.length;
  while (end > 0 && name.charCodeAt(end - 1) === 47) end--;
  return name.slice(0, end);
}

/**
 * Inflate, stopping after maxBytes. The size written in the zip header is
 * attacker-controlled, so the cap is enforced on bytes actually produced.
 */
async function inflateRaw(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  // Errors surface on the reader side; swallow them here to avoid unhandled rejections.
  writer.write(data as Uint8Array<ArrayBuffer>).catch(() => {});
  writer.close().catch(() => {});

  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - total;
    if (value.length >= room) {
      chunks.push(value.subarray(0, room));
      total += room;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}
