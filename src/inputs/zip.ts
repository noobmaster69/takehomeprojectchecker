import type { ArchiveEntry, Entry, Tree } from "../core/types.ts";

const SIG_EOCD = 0x06054b50; // end of central directory
const SIG_CEN = 0x02014b50; // central directory file header
const SIG_LOC = 0x04034b50; // local file header
const SIG_EOCD64 = 0x06064b50; // zip64 end of central directory
const SIG_EOCD64_LOCATOR = 0x07064b50; // says where the zip64 record is
const ZIP64_EXTRA = 0x0001; // per-entry block holding 64-bit sizes and offset
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;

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

  /** A 64-bit number from the archive. One too large to be a real size or offset stays "too large". */
  const u64 = (at: number): number => {
    if (at < 0 || at + 8 > buf.length) throw new Error("corrupt zip: a zip64 field runs past the end of the file");
    const v = dv.getBigUint64(at, true);
    return v > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(v);
  };

  /** Where the zip64 block sits inside an entry's extra field, if it has one. */
  const zip64Extra = (start: number, length: number): { from: number; to: number } | undefined => {
    const end = Math.min(start + length, buf.length);
    let q = start;
    while (q + 4 <= end) {
      const size = dv.getUint16(q + 2, true);
      if (dv.getUint16(q, true) === ZIP64_EXTRA) return { from: q + 4, to: Math.min(q + 4 + size, end) };
      q += 4 + size;
    }
    return undefined;
  };

  let total = dv.getUint16(eocd + 10, true);
  let cdOffset = dv.getUint32(eocd + 16, true);

  // Archives with more than 65,535 entries, or larger than 4 GB, keep the real
  // numbers in a second ("zip64") record that sits just before this one.
  if (eocd >= 20 && dv.getUint32(eocd - 20, true) === SIG_EOCD64_LOCATOR) {
    const at = u64(eocd - 12);
    if (at + 56 > buf.length || dv.getUint32(at, true) !== SIG_EOCD64) throw new Error("corrupt zip: the zip64 directory record is missing");
    const total64 = u64(at + 32);
    const offset64 = u64(at + 48);
    // Some tools use the zip64 record whenever it exists, others only when the
    // older record tells them to. If the two disagree, they list different files.
    if ((total !== U16_MAX && total !== total64) || (cdOffset !== U32_MAX && cdOffset !== offset64)) {
      throw new Error("this zip has two directory records that disagree, so different tools would list different files in it");
    }
    total = total64;
    cdOffset = offset64;
  } else if (cdOffset === U32_MAX) {
    throw new Error("corrupt zip: marked as zip64 but the zip64 directory record is missing");
  }
  if (total > limits.maxEntries) throw new Error(`archive has ${total} entries; limit is ${limits.maxEntries}`);

  const utf8 = new TextDecoder("utf-8");
  const entries: ZipEntry[] = [];
  let p = cdOffset;
  for (let n = 0; n < total; n++) {
    if (p + 46 > buf.length || dv.getUint32(p, true) !== SIG_CEN) throw new Error("corrupt zip central directory");
    const madeBy = dv.getUint16(p + 4, true);
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    let compSize = dv.getUint32(p + 20, true);
    let size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const externalAttrs = dv.getUint32(p + 38, true);
    let locOffset = dv.getUint32(p + 42, true);
    const rawName = utf8.decode(buf.subarray(p + 46, p + 46 + nameLen));

    // A value that does not fit in 32 bits is written as all ones, and the real
    // one follows in the zip64 block: size, compressed size, offset, in that order.
    if (size === U32_MAX || compSize === U32_MAX || locOffset === U32_MAX) {
      const block = zip64Extra(p + 46 + nameLen, extraLen);
      let q = block?.from ?? 0;
      const next = (current: number): number => {
        if (current !== U32_MAX || !block || q + 8 > block.to) return current;
        q += 8;
        return u64(q - 8);
      };
      size = next(size);
      compSize = next(compSize);
      locOffset = next(locOffset);
    }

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
      let localComp = dv.getUint32(loc + 18, true);
      let localSize = dv.getUint32(loc + 22, true);
      if (localComp === U32_MAX || localSize === U32_MAX) {
        // zip64: this header keeps both sizes in its own zip64 block.
        const block = zip64Extra(loc + 30 + nameLen, dv.getUint16(loc + 28, true));
        if (!block || block.from + 16 > block.to) return undefined;
        localSize = u64(block.from);
        localComp = u64(block.from + 8);
      }
      if (localComp !== e.compSize || localSize !== e.size) return "the two headers give different sizes";
    }
    return undefined;
  }

  async function readEntry(e: ZipEntry, maxBytes: number): Promise<Uint8Array> {
    if (e.encrypted) throw new Error("entry is password-protected");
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
