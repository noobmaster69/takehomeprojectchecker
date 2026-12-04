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
