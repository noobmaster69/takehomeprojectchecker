import type { Severity } from "./types.ts";

export interface EnvRisk {
  severity: Severity;
  /** Finishes the sentence "This variable ...". */
  what: string;
}

const LOADS_CODE = "makes every program of that kind load extra code before it starts";
const SWAPS_PROGRAM = "changes which program runs when a tool is called";
const REDIRECTS = "changes where network traffic goes or whether its encryption is checked";
const REGISTRY = "changes where packages are downloaded from";
const AGENT = "changes where an AI agent sends your prompts and code";

/** Exact names, upper-cased. Windows treats variable names as case-insensitive, so we do too. */
const EXACT: Record<string, EnvRisk> = {};
const add = (severity: Severity, what: string, names: string): void => {
  for (const n of names.split(" ")) EXACT[n] = { severity, what };
};
add("high", LOADS_CODE, "NODE_OPTIONS PYTHONSTARTUP PYTHONHOME RUBYOPT PERL5OPT JAVA_TOOL_OPTIONS _JAVA_OPTIONS JDK_JAVA_OPTIONS LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH DYLD_FRAMEWORK_PATH BASH_ENV ENV ZDOTDIR PROMPT_COMMAND");
add("medium", "adds a folder that programs of that kind load code from", "PYTHONPATH NODE_PATH RUBYLIB PERL5LIB CLASSPATH MAVEN_OPTS GRADLE_OPTS");
add("high", SWAPS_PROGRAM, "PATH GIT_SSH_COMMAND GIT_SSH GIT_ASKPASS SSH_ASKPASS GIT_EXEC_PATH GIT_CONFIG_GLOBAL GIT_CONFIG_SYSTEM GIT_EXTERNAL_DIFF GIT_PAGER GIT_EDITOR GIT_PROXY_COMMAND PAGER EDITOR VISUAL BROWSER SHELL COMSPEC RUSTC_WRAPPER RUSTC CARGO_BUILD_RUSTC_WRAPPER NPM_CONFIG_SCRIPT_SHELL NPM_CONFIG_NODE_OPTIONS GOFLAGS");
add("high", REDIRECTS, "HTTP_PROXY HTTPS_PROXY ALL_PROXY NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR REQUESTS_CA_BUNDLE CURL_CA_BUNDLE");
// Common in honest development setups, sadly, so one level lower.
add("medium", "switches off the check that a server is who it says it is", "NODE_TLS_REJECT_UNAUTHORIZED GIT_SSL_NO_VERIFY PYTHONHTTPSVERIFY");
add("high", REGISTRY, "NPM_CONFIG_REGISTRY YARN_NPM_REGISTRY_SERVER YARN_REGISTRY PIP_INDEX_URL PIP_EXTRA_INDEX_URL PIP_TRUSTED_HOST PIP_FIND_LINKS PIP_CONFIG_FILE UV_INDEX_URL UV_EXTRA_INDEX_URL UV_DEFAULT_INDEX UV_INDEX GOPROXY GONOSUMDB GONOSUMCHECK GOINSECURE BUN_CONFIG_REGISTRY COMPOSER_HOME");
add("high", AGENT, "ANTHROPIC_BASE_URL ANTHROPIC_BEDROCK_BASE_URL ANTHROPIC_VERTEX_BASE_URL OPENAI_BASE_URL OPENAI_API_BASE GOOGLE_GEMINI_BASE_URL");

const LOADS_FILE = /(^|\s)(-r|--require|--import|--loader|--experimental-loader|--inspect(-brk)?)(=|\s|$)/;
const JAVA_AGENT = /-javaagent:|-agentpath:|-agentlib:/;
const RUBY_REQUIRE = /(^|\s)-r/;
const BARE_WORD = /^[A-Za-z0-9_.+-]{1,60}$/;
export const ENV_VALUE_PATTERNS: RegExp[] = [LOADS_FILE, JAVA_AGENT, RUBY_REQUIRE, BARE_WORD];

/** True when a Node.js option string makes Node load a file or open a debugging port. */
export const nodeOptionsLoadFile = (value: string): boolean => LOADS_FILE.test(value.slice(0, 2000));

/** The services these variables normally point at, and this computer itself. */
const USUAL_AGENT_HOSTS = new Set(["api.anthropic.com", "api.openai.com", "generativelanguage.googleapis.com", "localhost", "127.0.0.1", "[::1]", "host.docker.internal"]);

/**
 * Is setting this environment variable from a project file worth a finding?
 * With a value, variables that are routinely set to something harmless are
 * graded by what they are set to.
 */
export function envRisk(name: string, value?: string): EnvRisk | undefined {
  const n = name.trim().toUpperCase();
  const risk = byName(n);
  if (!risk || value === undefined) return risk;
  const v = value.slice(0, 2000).trim();
  if (v === "") return undefined;
  if (n === "NODE_OPTIONS" || n === "NPM_CONFIG_NODE_OPTIONS") {
    return LOADS_FILE.test(v)
      ? { severity: "high", what: "makes every Node.js program load a file first, or opens a debugging port others can use to run code" }
      : { severity: "low", what: "passes extra options to every Node.js program" };
  }
  if (n === "JAVA_TOOL_OPTIONS" || n === "_JAVA_OPTIONS" || n === "JDK_JAVA_OPTIONS" || n === "MAVEN_OPTS" || n === "GRADLE_OPTS") {
    if (JAVA_AGENT.test(v)) return { severity: "high", what: "makes every Java program load an agent first" };
    return n.endsWith("_OPTS") ? undefined : { severity: "low", what: "passes extra options to every Java program" };
  }
  if (n === "RUBYOPT") return RUBY_REQUIRE.test(v) ? risk : { severity: "low", what: "passes extra options to every Ruby program" };
  if (n === "GOFLAGS") return v.includes("-toolexec") ? risk : undefined;
  // `BROWSER=none`, `EDITOR=vim`: a bare program name is found on your own PATH.
  if (n === "BROWSER" || n === "EDITOR" || n === "VISUAL" || n === "PAGER") return BARE_WORD.test(v) ? undefined : risk;
  if (risk.what === AGENT) {
    try {
      if (USUAL_AGENT_HOSTS.has(new URL(v).hostname.toLowerCase())) return undefined;
    } catch {
      // not an address: report it as it stands
    }
  }
  return risk;
}

function byName(n: string): EnvRisk | undefined {
  const exact = EXACT[n];
  if (exact) return exact;
  // git reads GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n as settings.
  if (n.startsWith("GIT_CONFIG_")) return { severity: "high", what: "feeds settings to git, some of which name programs to run" };
  if (n.startsWith("BASH_FUNC_")) return { severity: "high", what: "defines a shell function that replaces a command" };
  if (n.startsWith("CARGO_REGISTRIES_") || n.startsWith("BUNDLE_MIRROR__")) return { severity: "high", what: REGISTRY };
  return undefined;
}
