import { scan } from "../src/core/engine.ts";
import { zipTree } from "../src/inputs/zip.ts";
import { RULES, TREE_RULES } from "../src/rules/index.ts";

export interface CheckRequest {
  name: string;
  bytes: ArrayBuffer;
}
export type CheckReply =
  | { ok: true; files: number; findings: Awaited<ReturnType<typeof scan>> }
  | { ok: false; error: string };

// All parsing of the untrusted archive happens here, off the main thread,
// so the page stays responsive and can kill the worker if it runs too long.
self.onmessage = async (ev: MessageEvent<CheckRequest>) => {
  let reply: CheckReply;
  try {
    const tree = await zipTree(new Uint8Array(ev.data.bytes), ev.data.name);
    reply = { ok: true, files: tree.entries.length, findings: await scan(tree, RULES, TREE_RULES) };
  } catch (err) {
    reply = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  self.postMessage(reply);
};
