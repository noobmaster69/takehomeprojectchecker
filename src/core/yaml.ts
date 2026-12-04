// A guarded front door to the YAML parser (safety rule S5: bounded work).
//
// The `yaml` package is what Docker Compose-style tools' own parsers agree with
// on honest files, but it was not built for hostile ones: a megabyte of "["
// exhausts memory, and long runs of quotes, anchors or stray brackets take time
// that grows with the square of the file size. Files that tools read as YAML
// configuration are a few kilobytes, so anything outside these limits is
// refused, and the engine reports the refusal as a finding.
import { parse } from "yaml";

const MAX_CHARS = 64 * 1024;
const MAX_LINE_CHARS = 4000;
const MAX_FLOW_DEPTH = 64;

export function readYaml(text: string): unknown {
  if (text.length > MAX_CHARS) throw new Error(`YAML file is ${Math.ceil(text.length / 1024)} kB, too large to analyse`);
  let depth = 0;
  let lineStart = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) lineStart = i + 1;
    else if (i - lineStart >= MAX_LINE_CHARS) throw new Error(`YAML file has a line longer than ${MAX_LINE_CHARS} characters`);
    else if (c === 91 || c === 123) {
      if (++depth > MAX_FLOW_DEPTH) throw new Error(`YAML file nests brackets more than ${MAX_FLOW_DEPTH} deep`);
    } else if ((c === 93 || c === 125) && depth > 0) depth--;
  }
  // `merge: true`: these tools honour `<<: *anchor`, so a setting can sit in an
  // anchor far from the place that ends up with it.
  // `logLevel: "error"`: at the default level the parser prints warnings that
  // quote the file, and nothing from a target file may reach the terminal
  // unescaped (S7). ("silent" would also swallow parse errors; we want those thrown.)
  return parse(text, { merge: true, logLevel: "error" });
}
