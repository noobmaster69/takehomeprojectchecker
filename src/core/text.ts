/** Decode file bytes the way editors do: honour a byte-order mark, otherwise UTF-8. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bytes = bytes.subarray(3);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

/** True for code points that are invisible or that reorder text on screen. */
export function isHiddenCodePoint(c: number): boolean {
  return (
    (c >= 0x200b && c <= 0x200f) || // zero-width space/joiners, LRM, RLM
    (c >= 0x202a && c <= 0x202e) || // bidi embeddings and overrides
    (c >= 0x2060 && c <= 0x2069) || // word joiner, invisible operators, bidi isolates
    c === 0xfeff || // zero-width no-break space (BOM inside text)
    c === 0x00ad || // soft hyphen
    (c >= 0xe0000 && c <= 0xe007f) // Unicode "tag" characters: invisible ASCII copies
  );
}

/**
 * Make untrusted text safe to print in a terminal or a web page.
 * Control characters and hidden code points become visible <U+XXXX> markers,
 * so a hostile file name cannot move the cursor, recolour the report or hide text.
 */
export function printable(s: string, max = 160): string {
  let out = "";
  let count = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (count++ >= max) {
      out += "…";
      break;
    }
    if (c === 0x09) out += " ";
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || isHiddenCodePoint(c)) {
      out += `<U+${c.toString(16).toUpperCase().padStart(4, "0")}>`;
    } else out += ch;
  }
  return out;
}

/** 1-based line number of a character offset. */
export function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

export const base = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

// Path matching ignores case on purpose. macOS and Windows file systems do, so
// `.VSCode/Tasks.json` is honoured by the real tool and must be caught here too.

/** True when the file name equals `name`. */
export const named = (p: string, name: string): boolean => base(p).toLowerCase() === name.toLowerCase();

/** True when `p` is `suffix` itself or ends with `/suffix` (matches at any depth). */
export const under = (p: string, suffix: string): boolean => {
  const a = p.toLowerCase();
  const b = suffix.toLowerCase();
  return a === b || a.endsWith("/" + b);
};

/** True when one of the path segments equals `segment`. */
export const hasSegment = (p: string, segment: string): boolean =>
  ("/" + p + "/").toLowerCase().includes("/" + segment.toLowerCase() + "/");

/** Folder part of a path ("" for a top-level entry). */
export const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** Lower-cased extension without the dot ("" when there is none). */
export const extOf = (p: string): string => {
  const name = base(p);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

/**
 * Line numbers for many offsets in one text. `lineAt` walks the text on every
 * call; inside a loop over items the sender controls that is quadratic. This
 * indexes the newlines once and then answers each offset by binary search.
 */
export function lineCounter(text: string): (index: number) => number {
  let starts: number[] | undefined;
  return (index) => {
    if (!starts) {
      starts = [0];
      for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
    }
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/** Longest stretch of one line a pattern is ever run against. */
export const MAX_LINE = 2000;

/**
 * Call `fn` for each line, cut to MAX_LINE characters. Returning false stops.
 * Content checks go through here so no pattern ever sees an unbounded line.
 */
export function eachLine(text: string, fn: (line: string, lineNo: number, fullLength: number) => boolean | void): void {
  let start = 0;
  let lineNo = 1;
  while (start <= text.length) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    const stop = Math.min(end, start + MAX_LINE);
    if (fn(text.slice(start, stop), lineNo, end - start) === false) return;
    start = end + 1;
    lineNo++;
  }
}

/**
 * Like eachLine, but a line longer than MAX_LINE is handed over in pieces that
 * overlap, so a pattern still gets to see all of it. For checks where "it is
 * somewhere on a very long line" must not be a hiding place.
 */
export function eachPiece(text: string, fn: (piece: string, lineNo: number) => boolean | void, overlap = 200): void {
  let start = 0;
  let lineNo = 1;
  while (start <= text.length) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    for (let at = start; ; at += MAX_LINE - overlap) {
      if (fn(text.slice(at, Math.min(end, at + MAX_LINE)), lineNo) === false) return;
      if (at + MAX_LINE >= end) break;
    }
    start = end + 1;
    lineNo++;
  }
}
