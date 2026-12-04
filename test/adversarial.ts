// Inputs built to make careless parsing slow. Shared by the safety tests and
// by `npm run stress`, which runs the same matrix at full size.

/** One path for every kind of file a rule reads. The safety test checks that every rule matches at least one. */
export const RULE_PATHS = [
  ".vscode/tasks.json", ".vscode/settings.json", "a.code-workspace", ".vscode/launch.json", ".vscode/mcp.json", ".devcontainer/devcontainer.json",
  ".claude/settings.json", ".mcp.json", ".codex/config.toml", ".gemini/settings.json", "CLAUDE.md", ".git/config", ".git/hooks/pre-commit",
  "package.json", ".npmrc", ".yarnrc.yml", ".yarnrc", ".pnpmfile.cjs", "setup.py", "pyproject.toml", "requirements.txt", "pip.conf", "Pipfile", "uv.toml",
  "gradle/wrapper/gradle-wrapper.properties", "README.md", "scripts/a.sh", "src/a.js", "vite.config.ts", "Dockerfile", ".env", ".envrc", "docker-compose.yml", "config/a.yml", "Makefile",
];

/** Short pieces that are repeated to fill a file. */
export const UNITS = [
  "a", " ", "\n", "\t", "[", "{", '"', "'", "\\", "#", "=", ":", "- ", "&a ", "*a ", "<<: ", ".a/", "\\\n", "a\\\n", "curl ", "| sh ", "curl x | ", "_0x1234 ", "eval(", "require(",
  "$(curl ", "ignore ", "without tell ", "do not ", "send ", "\\x41", "[a]\n", "a=b\n", "a = \\\n", '{"a":', "disable ", "click ", "enter ", "sudo ", "-r ", "export A=", "x @ ", "(;=", "​", "é",
];

export const fill = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

/** Small deterministic random generator, so a failing fuzz case can be replayed from its seed. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
