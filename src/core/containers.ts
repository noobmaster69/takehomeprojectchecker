// What a container definition can reach on the computer that runs it.
// Shared by the dev container and compose checks.
import { resolveInside } from "./tree.ts";
import type { Severity } from "./types.ts";

/** Where a container file sits, so that "../.." in it can be followed on paper. */
export interface Place {
  /** Path of the file that holds the mount. */
  path: string;
  /** The project's top folder inside the tree ("" when the tree is the project). */
  root: string;
}

const HOME_PREFIXES = ["~", "$home", "${home}", "${localenv:home}", "${localenv:userprofile}", "${env:home}", "$userprofile", "%userprofile%", "${userprofile}"];
const SECRET_FOLDERS: [string, string][] = [
  ["/.ssh", "your SSH keys"],
  ["/.aws", "your AWS credentials"],
  ["/.gnupg", "your GPG keys"],
  ["/.kube", "your Kubernetes credentials"],
  ["/.docker", "your Docker credentials"],
  ["/.config/gcloud", "your Google Cloud credentials"],
  ["/.azure", "your Azure credentials"],
  ["/.config/gh", "your GitHub login"],
  ["/.netrc", "your saved passwords for network tools"],
  ["/.npmrc", "your npm login token"],
  ["/.git-credentials", "your saved git passwords"],
  ["/.password-store", "your password store"],
  ["/library/keychains", "your macOS keychain"],
  ["/.mozilla", "your browser profile"],
  ["/.config/google-chrome", "your browser profile"],
  ["/library/application support", "your application data, browser profiles included"],
  ["/appdata", "your application data, browser profiles included"],
];

const OUTSIDE = "a folder outside the project";
const SOCKET = "the Docker control socket, which is enough to take over your whole computer";

/**
 * If a container is given this place on your computer, say what that hands over.
 * With `place`, a relative path is followed from the file that names it: ".."
 * in `.devcontainer/compose.yaml` is the project folder itself, not its parent.
 */
export function sensitiveHostPath(source: string, place?: Place): string | undefined {
  const s = source.trim().replace(/\\/g, "/").toLowerCase();
  if (s === "") return undefined;
  if (s.endsWith("docker.sock") || s.endsWith("podman.sock") || s.endsWith("containerd.sock") || s.includes("docker_engine")) {
    return SOCKET;
  }
  for (const [folder, what] of SECRET_FOLDERS) {
    if (s.includes(folder + "/") || s.endsWith(folder)) return what;
  }
  if (s === "/") return "your entire disk";
  for (const prefix of HOME_PREFIXES) {
    if (s === prefix || s === prefix + "/") return "your whole home folder";
  }
  if (/^\/(home|users)\/[^/]+\/?$/.test(s) || s === "/root" || s === "/home" || s === "/users") return "your whole home folder";
  if (s === "/etc" || s.startsWith("/etc/") || s === "/proc" || s === "/var/run" || s === "/run") return "a system folder of your computer";
  if (s === ".." || s.startsWith("../") || s.includes("/../") || s.endsWith("/..")) {
    if (place && (s === ".." || s.startsWith("../") || s.startsWith("./"))) {
      const resolved = resolveInside(place.path, source.trim());
      const insideProject = resolved !== null && (place.root === "" || resolved === place.root || resolved.startsWith(place.root + "/"));
      if (insideProject) return undefined;
    }
    return OUTSIDE;
  }
  return undefined;
}

/**
 * Host side of a `source:target[:mode]` volume, or of a `--mount`-style
 * `type=bind,source=...,target=...` string. Undefined for named volumes.
 */
export function mountSource(spec: string): string | undefined {
  const s = spec.trim();
  if (s.includes("=") && (s.includes("source=") || s.includes("src=") || s.includes("type="))) {
    for (const part of s.split(",")) {
      const eq = part.indexOf("=");
      const key = part.slice(0, eq).trim().toLowerCase();
      if (key === "source" || key === "src") return part.slice(eq + 1).trim();
    }
    return undefined;
  }
  // A Windows drive letter is not a separator.
  const from = /^[A-Za-z]:[\\/]/.test(s) ? 2 : 0;
  const colon = s.indexOf(":", from);
  const source = colon < 0 ? s : s.slice(0, colon);
  // No slash, dot or variable at the start: a named volume, not a place on your disk.
  return /^[./~$%\\]|^[A-Za-z]:/.test(source) ? source : undefined;
}

const BROAD_CAPABILITIES = new Set(["ALL", "SYS_ADMIN", "SYS_MODULE", "SYS_RAWIO", "SYS_BOOT", "DAC_READ_SEARCH", "NET_ADMIN", "BPF"]);

/** Capabilities from the list that hand over the machine. Routine ones (SYS_PTRACE for debuggers, IPC_LOCK) are left out. */
export function broadCapabilities(caps: unknown): string[] {
  if (!Array.isArray(caps)) return [];
  return caps.filter((c): c is string => typeof c === "string").filter((c) => BROAD_CAPABILITIES.has(c.toUpperCase().replace(/^CAP_/, "")));
}

export interface Access {
  severity: Severity;
  title: string;
  excerpt: string;
  why: string;
}

const NAMESPACES: Record<string, string> = {
  pid: "sees and can signal every process on your computer",
  network: "uses your computer's network directly, so it can reach services that only listen locally",
  net: "uses your computer's network directly, so it can reach services that only listen locally",
  ipc: "shares memory with programs on your computer",
  userns: "runs as your real user rather than a mapped one",
};

/** Findings for `docker run`-style arguments (dev container `runArgs`). */
export function runArgsAccess(args: unknown): Access[] {
  if (!Array.isArray(args)) return [];
  const out: Access[] = [];
  const list = args.filter((a): a is string => typeof a === "string");
  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    const eq = arg.indexOf("=");
    const flag = (eq < 0 ? arg : arg.slice(0, eq)).toLowerCase();
    const takesValue = ["--pid", "--network", "--net", "--ipc", "--userns", "--cap-add", "--security-opt", "-v", "--volume", "--mount", "--device"].includes(flag);
    const value = eq >= 0 ? arg.slice(eq + 1) : takesValue ? (list[++i] ?? "") : "";
    const shown = `${flag}${value ? " " + value : ""}`;
    if (flag === "--privileged") out.push(privileged(shown));
    else if (flag in { "--pid": 1, "--network": 1, "--net": 1, "--ipc": 1, "--userns": 1 } && value.toLowerCase() === "host") out.push(hostNamespace(flag.slice(2), shown));
    else if (flag === "--cap-add") out.push(...capabilities([value], shown));
    else if (flag === "-v" || flag === "--volume" || flag === "--mount") out.push(...mount(value, shown));
  }
  return out;
}

// Severities here follow how often honest projects do each thing (database
// images that need privileged mode, proxies that read the Docker socket,
// browsers that want shared memory). Handing over credentials is the rare one.
export const privileged = (excerpt: string): Access => ({
  severity: "medium",
  title: "Container runs in privileged mode",
  excerpt,
  why: "A privileged container can reach your computer's devices and disks; getting out of it is trivial.",
});

export function hostNamespace(kind: string, excerpt: string): Access {
  return {
    // Shared memory is what browser test images ask for and gives the least away.
    severity: kind === "ipc" ? "low" : "medium",
    title: `Container shares your computer's ${kind === "net" ? "network" : kind === "pid" ? "process list" : kind}`,
    excerpt,
    why: `The container ${NAMESPACES[kind] ?? "is not isolated from your computer in this respect"}.`,
  };
}

export function capabilities(caps: unknown, excerpt?: string): Access[] {
  const broad = broadCapabilities(caps);
  if (broad.length === 0) return [];
  return [{
    // Part of what "privileged" grants, so never graded above it.
    severity: "medium",
    title: "Container is given extra system powers",
    excerpt: excerpt ?? broad.join(", "),
    why: "These capabilities let code in the container change your computer's network or disks, or leave the container altogether.",
  }];
}

export function mount(spec: string, excerpt?: string, place?: Place): Access[] {
  const source = mountSource(spec);
  const what = source === undefined ? undefined : sensitiveHostPath(source, place);
  if (what === undefined) return [];
  return [{
    severity: what === OUTSIDE || what === SOCKET || what === "a system folder of your computer" ? "medium" : "high",
    title: "Container is given a folder from your own computer",
    excerpt: excerpt ?? spec,
    why: `Code in the container can read ${what}.`,
  }];
}
