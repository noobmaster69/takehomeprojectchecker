export type Severity = "info" | "low" | "medium" | "high" | "critical";
export const SEVERITIES: readonly Severity[] = ["info", "low", "medium", "high", "critical"];

/** The moment in the candidate's workflow at which something would run. */
export type Trigger =
  | "unpack" // extracting the archive
  | "enter" // cd into the folder (shell prompt, direnv, mise)
  | "open-editor" // opening the folder in an editor or IDE
  | "open-agent" // starting an AI coding agent in the folder
  | "git" // any git command: status, commit, checkout, pull
  | "install" // installing dependencies
  | "run" // build, test, start, debug
  | "container" // docker compose / dev container
  | "manual"; // only if you run it by hand, usually because the README says to

/** Report order: the order in which a candidate normally hits these moments. */
export const TRIGGERS: readonly Trigger[] = [
  "unpack", "enter", "open-editor", "open-agent", "git", "install", "run", "container", "manual",
];

/** Does the tool that would run this ask the user first? */
export type Gate =
  | "none" // runs with no question asked
  | "prompt" // the tool shows a trust / allow dialog first
  | "opt-in"; // needs a setting the user must have turned on earlier

export interface Entry {
  /** POSIX-style path relative to the scan root, exactly as stored. Never normalised. */
  path: string;
  kind: "file" | "dir" | "symlink" | "other";
  size: number;
  /** Unix permission bits (0o7777 mask) when the source records them. */
  mode?: number;
  /** For symlinks: the stored target, unresolved. */
  linkTarget?: string;
}

/** A read-only view of the thing being scanned. Directory, zip and tar all produce one. */
export interface Tree {
  source: string;
  entries: Entry[];
  /** Returns at most maxBytes from the start of the file. Never follows symlinks. */
  read(path: string, maxBytes: number): Promise<Uint8Array>;
}

export interface Finding {
  ruleId: string;
  title: string;
  severity: Severity;
  trigger: Trigger;
  gate: Gate;
  path: string;
  line?: number;
  /** The command or value that would run. Untrusted: sanitise before display. */
  excerpt?: string;
  /** One plain sentence: what happens and when. */
  why: string;
  /** One plain sentence: what the candidate should do. */
  fix: string;
}

export interface FileCtx {
  entry: Entry;
  tree: Tree;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
}

export type Emit = (finding: Omit<Finding, "ruleId">) => void;

/** A rule that inspects one file at a time. */
export interface Rule {
  id: string;
  summary: string;
  /**
   * False for broad content rules (for example "any text file"). The engine then
   * will not report a symlink with a matching name as a hidden config file.
   */
  configPath?: boolean;
  match(path: string, entry: Entry): boolean;
  check(file: FileCtx, emit: Emit): Promise<void> | void;
}

/** A rule that needs to see the whole tree (sibling files, directory shapes). */
export interface TreeRule {
  id: string;
  summary: string;
  checkTree(tree: Tree, emit: Emit): Promise<void> | void;
}
