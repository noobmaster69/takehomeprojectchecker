// What kind of file a path is, judged by name alone.
import { base, extOf, hasSegment } from "./text.ts";
import type { Gate, Severity, Trigger } from "./types.ts";
import { SEVERITIES } from "./types.ts";

const SOURCE_EXT = new Set(["js", "cjs", "mjs", "jsx", "ts", "mts", "cts", "tsx", "py", "rb", "go", "rs", "java", "kt", "kts", "cs", "php", "pl", "lua", "swift", "scala", "sh", "bash", "zsh", "ps1", "bat", "cmd", "command", "gradle"]);
const SCRIPT_EXT = new Set(["sh", "bash", "zsh", "ps1", "bat", "cmd", "command"]);
const JS_EXT = new Set(["js", "cjs", "mjs", "jsx", "ts", "mts", "cts", "tsx"]);
const DOC_EXT = new Set(["md", "mdx", "markdown", "txt", "rst", "adoc"]);
const DATA_EXT = new Set(["json", "jsonc", "yml", "yaml", "toml", "xml", "ini", "cfg", "conf", "properties", "html", "htm"]);
const BUILD_FOLDERS = ["dist", "build", "out", "target", "vendor", "third_party", "bower_components", ".next", ".nuxt", "coverage", "__snapshots__", ".yarn"];
const MAKE_NAMES = new Set(["makefile", "gnumakefile", "justfile", "rakefile", "taskfile.yml", "taskfile.yaml"]);

export const isJs = (p: string): boolean => JS_EXT.has(extOf(p));
export const isScript = (p: string): boolean => SCRIPT_EXT.has(extOf(p)) || MAKE_NAMES.has(base(p).toLowerCase()) || extOf(p) === "mk";
export const isSourceCode = (p: string): boolean => SOURCE_EXT.has(extOf(p)) || isScript(p);
/** Web pages of documentation: data by format, prose by content. */
export const isHtml = (p: string): boolean => extOf(p) === "html" || extOf(p) === "htm";
export const isDoc = (p: string): boolean => DOC_EXT.has(extOf(p)) || /^(readme|instructions|setup|install|getting[-_ ]?started|contributing)$/i.test(base(p));
export const isData = (p: string): boolean => DATA_EXT.has(extOf(p));
export const isDockerfile = (p: string): boolean => /^(dockerfile|containerfile)(\..+)?$|\.dockerfile$/i.test(base(p));
export const isDependencyFolder = (p: string): boolean => hasSegment(p, "node_modules") || hasSegment(p, ".git");
export const isCiConfig = (p: string): boolean =>
  hasSegment(p, ".github") || hasSegment(p, ".circleci") || hasSegment(p, ".gitlab") || /^\.gitlab-ci\.ya?ml$|^azure-pipelines\.ya?ml$|^\.travis\.yml$|^jenkinsfile$/i.test(base(p));

/** Generated or copied-in code that nobody is expected to read line by line. */
export const isBuildOutput = (p: string): boolean =>
  BUILD_FOLDERS.some((f) => hasSegment(p, f)) || /[.-](min|bundle|chunk|umd|esm|prod)\.[cm]?js$|\.map$|-lock\.|\.lock$/i.test(base(p));

export const NAME_CHECKS: RegExp[] = [
  /^(readme|instructions|setup|install|getting[-_ ]?started|contributing)$/i,
  /^(dockerfile|containerfile)(\..+)?$|\.dockerfile$/i,
  /[.-](min|bundle|chunk|umd|esm|prod)\.[cm]?js$|\.map$|-lock\.|\.lock$/i,
];

export interface AutoRun {
  trigger: Trigger;
  gate: Gate;
  /** Finishes "This file is ...". */
  what: string;
}

const EDITOR_CONFIG = /^(\.eslintrc|eslint\.config|\.prettierrc|prettier\.config|tailwind\.config|postcss\.config|\.stylelintrc|stylelint\.config|babel\.config|\.babelrc|jest\.config|vitest\.config|vitest\.workspace)\.[cm]?[jt]s$/i;
// "rollup.config.js" is configuration; "rollup.js" is just a file with that name.
const BUILD_CONFIG = /^((vite|vitest|webpack|rollup|next|nuxt|svelte|astro|metro|remix|esbuild|tsup|rspack|playwright|cypress|hardhat|commitlint|lint-staged|tsdown|rolldown)\.config(\.[a-z]{1,12})?|gatsby-(config|node)|karma\.conf|protractor\.conf|wdio\.conf|truffle-config|truffle|gulpfile(\.babel)?|gruntfile)\.[cm]?[jt]s$/i;
const TEST_SETUP = /^(conftest\.py|jest\.setup\.[cm]?[jt]s|setup-?tests?\.[cm]?[jt]sx?|vitest\.setup\.[cm]?[jt]s)$/i;

export const AUTORUN_PATTERNS: RegExp[] = [EDITOR_CONFIG, BUILD_CONFIG, TEST_SETUP];

/**
 * Files that tools load as code without being asked: the content checks report
 * one level higher in these, and at the moment the file is loaded.
 */
export function autoRun(p: string): AutoRun | undefined {
  const name = base(p);
  if (name.length > 80 || isDependencyFolder(p)) return undefined;
  if (EDITOR_CONFIG.test(name)) return { trigger: "open-editor", gate: "prompt", what: "a tool configuration written as code, which editor extensions load and run when the folder is opened and trusted" };
  if (BUILD_CONFIG.test(name)) return { trigger: "run", gate: "none", what: "a tool configuration written as code, which runs whenever you build, start or test the project" };
  if (TEST_SETUP.test(name)) return { trigger: "run", gate: "none", what: "a test setup file, which runs before the tests whenever you run them" };
  if (name.toLowerCase() === "setup.py") return { trigger: "install", gate: "none", what: "a Python build script, which runs when you install the project" };
  return undefined;
}

export const raise = (s: Severity): Severity => SEVERITIES[Math.min(SEVERITIES.indexOf(s) + 1, SEVERITIES.length - 1)];
export const lower = (s: Severity): Severity => SEVERITIES[Math.max(SEVERITIES.indexOf(s) - 1, 0)];
