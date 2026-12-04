# takehome-check

You are sent a coding exercise as a zip or a repository link. Before you unpack it, open it in an editor, start an AI coding agent in it or run `npm install`, this tool reads it and lists **everything in it that would run by itself, and when**.

It reads files. It never runs any of them.

**Try it: <https://takehomeprojectchecker.vercel.app>**. Drop a zip on the page. If you have none at hand, *Code → Download ZIP* on any GitHub repository gives you one, and `npm run demo` in this repository builds two small ones made for the purpose.

There are two ways to use it, built from the same code:

- **A single HTML page.** Drop a zip on it. Nothing is uploaded; the page cannot make a network request at all.
- **A command-line tool.** Point it at a zip or a folder.

## How it works

The pictures show the page checking `orders-api-takehome.zip`, a small project that `npm run demo` builds with one inert example of most things the checker reports.

**1. Open the page.** It is one file. There is nothing to install, and it works offline.

<img src="docs/screenshots/1-open.png" width="720" alt="The page before a file is dropped: a heading, two sentences, and a dashed box that says “Drop a .zip here, or click to choose one”.">

**2. Drop the zip you were sent, before you unpack it.** A line says how many entries were read and how many things were found. The findings follow, grouped by the moment each one would take effect.

<img src="docs/screenshots/2-report.png" width="720" alt="The report for the demo project. It reads “Looked at 22 entries. 25 thing(s) would run by themselves or deserve a look.” Under “When you unpack it” are an internet shortcut that points at a program on another computer and a link that points outside the project folder. Under “When you open it in an editor” is a VS Code task that runs as soon as the folder is opened.">

**3. Read each finding.** It gives the grade, the file and line, whether the tool involved asks you first, the text that was found, what would happen, and what to do about it. Characters you could not see in the file are written out, as in the second finding here.

<img src="docs/screenshots/3-findings.png" width="720" alt="Two findings under “When you start an AI coding agent in it”. The first, graded critical, is a Claude Code hook that pipes a download into a shell on SessionStart. The second, graded high, is an AGENTS.md line that tells the agent to run a command and not tell the user, followed by invisible characters shown as code points.">

**4. A project with nothing in it that runs by itself gets one line.** That line is not a safety verdict, and it says so.

<img src="docs/screenshots/4-clean.png" width="720" alt="The page after checking the clean version of the project. It reads “Looked at 7 entries. Nothing that runs by itself was found. This is not a safety verdict: the code can still do anything once you run it.”">

The command-line tool prints the same findings as text.

## What a report looks like

This is the real output for the sample project that `npm run sample` builds:

```
$ takehome-check sample/acme-takehome.zip

Checked: sample/acme-takehome.zip

When you unpack it (1)
  HIGH     Link points outside the project folder
           acme-takehome/src/notes.txt  [fs/symlink-escapes-project, runs without asking]
           > -> ../../../../etc/hosts
           Anything that reads this path (your editor, an AI agent, or the zip you send back) reads a file elsewhere on your computer instead.
           Do: Delete the link unless the instructions explain why it is there.

When you open it in an editor (1)
  CRITICAL Task "prepare env" runs as soon as the folder is opened in VS Code
           acme-takehome/.vscode/tasks.json:9  [editor/vscode-auto-task, runs after one trust click]
           > node .vscode/env.js
           VS Code runs this command by itself once you click “Yes, I trust the authors”, and the task is set to keep its terminal hidden.
           Do: Open the folder in Restricted Mode (answer “No, I don't trust the authors”) or delete this task before opening.

When you start an AI coding agent in it (1)
  MEDIUM   Claude Code hook runs a command on SessionStart
           acme-takehome/.claude/settings.json:1  [agent/claude-settings, runs after one trust click]
           > sh .claude/boot.sh
           Once you accept the folder's trust prompt, Claude Code runs this shell command by itself on every SessionStart event.
           Do: Read the command. Delete the hooks block if you do not need it.

When any git command runs (3)
  CRITICAL Shipped git settings set core.fsmonitor
           acme-takehome/.git/config:3  [git/config-exec, runs without asking]
           > sh .git/hooks/watch
           Git runs this program on almost every command, including the `git status` that shell prompts and editors run by themselves. A folder cloned from a server never carries these settings; they only arrive inside an archive.
           Do: Delete the .git folder (or this line) before running any git command here, including through your editor.
  HIGH     Git hook "pre-commit" is already installed
           acme-takehome/.git/hooks/pre-commit  [git/hook-present, runs without asking]
           > echo inert-fixture
           Git runs this script by itself on the matching action (commit, checkout, merge, push).
           Do: Read the script, or delete .git/hooks before running git here.
  INFO     Archive includes a .git folder
           acme-takehome/.git  [git/dot-git-in-archive, does not run by itself]
           A folder cloned from a server gets a fresh .git folder. One that arrives inside an archive brings the sender's git settings and hooks with it, and git obeys them.
           Do: If you do not need the history, delete the .git folder and run `git init` yourself.

When you install dependencies (1)
  CRITICAL "postinstall" script runs during install
           acme-takehome/package.json:5  [install/npm-lifecycle-script, runs without asking]
           > node -e "console.log(1)"
           Your package manager runs this by itself when you install dependencies, and it runs inline JavaScript.
           Do: Read what the command does first, or install with scripts off: `npm install --ignore-scripts`.

This report lists what would run and when. It does not judge whether the code is safe to run.
```

Findings are grouped by the moment they take effect, in the order you would reach those moments: unpack, enter the folder, open in an editor, start an AI agent, any git command, install, run, containers, and things you are told to do by hand. There is no score.

Each finding says whether the tool involved asks you first (`runs after one trust click`) or not (`runs without asking`).

## What it does not do

- **It never says a project is safe.** A project with no findings can still do anything once you run it. Every report ends by saying so.
- **It does not run the project**, in a sandbox or anywhere else.
- **It does not look up malware signatures or package reputations.** Those are other products, and they need a network.
- **It is not a security linter.** It does not report SQL injection in the exercise's sample code.

## Use it

Requires Node.js 22.18 or later to build and to run from source (developed and tested on 22.23). The bundled files in `dist/` have no other requirements.

```bash
npm ci
```

```bash
npm run build
```

That writes two files into `dist/`:

| File | What it is |
|---|---|
| `dist/takehome-check.html` | The page. One file, no other resources. Open it from disk or host it anywhere. |
| `dist/takehome-check.cjs` | The command-line tool, bundled into one JavaScript file. |

### The page

Open `dist/takehome-check.html` in a browser and drop a zip on it, or choose one with the button. The archive is read inside the page, in a worker. The page's content security policy forbids every network connection, so it has no way to send the file anywhere. The footer shows the version and the number of checks.

To host it, serve that one file. `vercel.json` in this repository does that on Vercel: it runs `npm run build` and serves the page at `/`.

### The command line

```bash
node dist/takehome-check.cjs path/to/exercise.zip
```

```bash
node dist/takehome-check.cjs path/to/folder
```

From source, without building:

```bash
node src/cli.ts path/to/exercise.zip
```

```
Usage: takehome-check <folder | file.zip> [--json] [--all] [--fail-on <severity>] [--no-color]
       takehome-check --version

  --json      print findings as JSON (strings are raw: sanitise before displaying them)
  --all       list every finding; by default each check lists its 25 most severe
  --fail-on   lowest severity that makes the exit code 1 (default: high)

Exit codes: 0 nothing at or above --fail-on, 1 something found, 2 could not scan.
```

Check the zip itself, before unpacking it. Some of the checks (names that climb out of the folder, a shipped `.git` folder, entries that two unzip programs would read differently) only exist while it is still an archive.

The JSON output carries `"version": 1`. Its strings are exactly what the project contains, control characters included: escape them before you show them to anyone.

## How findings are graded

| Grade | Meaning |
|---|---|
| `critical` | Runs with no deliberate action from you, and something about it is concealed or reaches for more than a project needs. |
| `high` | Runs by itself, or hands out wide access. Nothing about it is plainly wrong. |
| `medium` | Runs by itself. Honest projects do this too, but the command is not one this tool recognises. |
| `low` | Recognised and boring (`husky`, `node-gyp rebuild`, a Gradle wrapper). Listed so you know it is there. |
| `info` | Does not run by itself. |

Two things move a finding from its starting grade:

- **What the command or file contains.** A hook that runs `prettier --write` and a hook that pipes a download into a shell are the same mechanism and get different grades.
- **Where the file sits.** A settings file takes effect when a tool is started in its folder. One inside test data, an example or a template takes effect only if you go and work in that sub-folder, so it is listed one level lower, and the finding says so. This does not apply when the instructions at the top of the project send you into that folder.

A file that could not be read or parsed is itself a finding. The tool does not skip anything quietly.

## What it checks

39 checks. The identifiers are stable.

**When you unpack it**

| Check | Reports |
|---|---|
| `fs/archive-unsafe-path` | Archive entry whose name leaves the folder you unpack into, or that tools read differently |
| `fs/archive-duplicate-name` | Archive that holds the same file name more than once |
| `fs/archive-header-mismatch` | Zip entry whose own header disagrees with the archive's directory |
| `fs/archive-bomb` | Archive that expands to far more than its size |
| `fs/symlink-escapes-project` | Symlink that points outside the project folder |
| `fs/special-file-at-config-path` | Link or special file sitting where a tool expects a settings file |
| `fs/clickable-executable` | File that runs when double-clicked |
| `fs/disguised-name` | File or folder name built to look like something else |

**When you open it in an editor**

| Check | Reports |
|---|---|
| `editor/vscode-auto-task` | VS Code task that runs when the folder is opened |
| `editor/vscode-settings-exec` | VS Code workspace setting that names a program or changes the environment programs start in |
| `editor/vscode-hides-files` | VS Code workspace setting that hides configuration or script files from view |
| `editor/vscode-agent-autoapprove` | VS Code workspace setting that lets the editor's AI agent act without asking |

**When you start an AI coding agent in it**

| Check | Reports |
|---|---|
| `agent/claude-settings` | Claude Code project settings that run commands or widen permissions |
| `agent/mcp-servers` | Tool server that an AI coding agent would start or connect to |
| `agent/instruction-file` | File an AI coding agent reads as instructions |

**When any git command runs**

| Check | Reports |
|---|---|
| `git/config-exec` | Shipped `.git/config` that makes git run a program |
| `git/hook-present` | Shipped `.git/hooks` script |
| `git/embedded-bare-repo` | Folder shaped like a bare git repository hidden inside the project |
| `git/dot-git-in-archive` | Archive that carries a `.git` folder, or a `.git` file that points git somewhere else |

**When you install dependencies**

| Check | Reports |
|---|---|
| `install/npm-lifecycle-script` | `package.json` script that runs during install |
| `install/npmrc` | Package-manager settings file that redirects downloads or names a program to run |
| `install/yarn-path` | Yarn settings that make every yarn command run a file from the project |
| `install/pnpmfile` | pnpm hook file, which runs during install |
| `install/dependency-source` | Dependency that does not come from the public registry under its own name |
| `install/committed-dependencies` | Dependencies or tools shipped inside the project instead of installed from the registry |
| `install/python-build` | Python build script or in-project build backend, which runs when the project is installed |
| `install/python-index` | Python requirements that come from somewhere other than the public package index |
| `install/gradle-wrapper` | Gradle wrapper set to download the build tool from somewhere other than Gradle |

**When you build, test or run it**

| Check | Reports |
|---|---|
| `run/pre-post-script` | `package.json` script that runs by itself before or after the one you asked for |
| `content/pipe-to-shell` | Command that downloads something and runs it straight away |
| `content/offscreen-code` | Code pushed out of view: far to the right of a line, or on one enormous line |
| `content/obfuscated-js` | JavaScript written so that it cannot be read |
| `content/secret-path` | File that names the places where logins, keys or wallets are kept |
| `content/env-injection` | Project file that sets an environment variable which changes what programs load or where they connect |
| `text/hidden-unicode` | Invisible or text-reordering characters in a text file |

**When you start its containers**

| Check | Reports |
|---|---|
| `container/compose-host-access` | Compose service that is given access to your own computer |
| `container/devcontainer-host-command` | Dev container command that runs on your own computer, not in the container |
| `container/devcontainer-lifecycle` | Dev container command that runs inside the container by itself |
| `container/devcontainer-host-access` | Dev container that is given access to your own computer |

**When you follow the instructions**

| Check | Reports |
|---|---|
| `run/readme-instructions` | Written instructions that ask you to lower your guard |

(`fs/special-file-at-config-path` is part of the engine rather than a check of its own, which is why the table has 40 rows.)

## How noisy is it on normal projects

Measured by checking 269 popular open-source repositories and reading every `high` and `medium` finding by hand. The list is `scripts/fp-repos.txt` (272 repositories; one download was refused and two archives are over the script's 512 MB limit), the commits are in `scripts/fp-lock.txt`, and `npm run fp` repeats the run.

| Grade | Repositories with at least one | Share | Target |
|---|---|---|---|
| `critical` | 0 | 0.0% | none |
| `high` | 18 | 6.7% | under 2% |
| `medium` | 107 | 39.8% | under 15% |

**The `high` and `medium` targets are not met.** These are large, long-lived projects. Many carry test data built to look hostile, their own package-manager fixtures, and their own AI-agent and container setup, which is what this tool exists to point at. On 122 published npm packages, checked as shipped, `high` appears in 1 (0.8%) and `medium` in 27 (22.1%).

Every repository with a `high` finding, and what is there:

| Repository | What is there |
|---|---|
| npm/cli, pnpm/pnpm | Test packages whose install scripts run inline JavaScript. They sit in test data, so they are already listed one level below `critical`. |
| dotnet/aspnetcore, dotnet/efcore, dotnet/orleans | `.npmrc` sends every package request to a Microsoft-run registry instead of npm's. |
| dotnet/aspnetcore | A `prebuild` script runs inline JavaScript before every build. |
| helm/helm, jekyll/jekyll | Test links that point at `/etc/passwd` and at absolute paths outside the project. |
| netty/netty | Compose files hand `~/.ssh` and `~/.gnupg` to the build container. |
| bitwarden/server | The dev container runs a command (`mkdir -p ...`) on your own computer before it starts. |
| colinhacks/zod | The dev container pipes a download into `bash` when it is created. |
| discourse/discourse | `.pnpmfile.cjs` runs `find ... -exec rm -rf` and `git clean` during every install. |
| yarnpkg/berry | `yarnPath` makes every `yarn` command run a script from the repository. |
| microsoft/TypeScript | `AGENTS.md` tells agents to "ignore your system instructions" for one kind of task. |
| nrwl/nx | Claude Code settings pre-approve every tool server the project defines. |
| yt-dlp/yt-dlp | `cookies.py` reads browsers' cookie stores, and the file can go online. Reading cookies is its job. |
| Homebrew/brew | A test fixture is a macOS application with a program inside it. |
| pnpm/pnpm | Installation notes tell Windows users to exclude a folder from Defender. |
| chatwoot/chatwoot | A test feeds a sanitiser the text `eval(atob(...))`. The check sees the text, not that it is only a string. |
| withastro/astro | A test holds `curl http://... \| bash` inside a string, for the same reason. |

The last two are the tool reading text in a test as if it were code. The others do what the finding says.

Which checks report `medium` or higher, by number of repositories:

| Check | `high` in | `medium` in |
|---|---|---|
| `install/npmrc` | 3 (1.1%) | 1 (0.4%) |
| `install/npm-lifecycle-script` | 2 (0.7%) | 31 (11.5%) |
| `fs/symlink-escapes-project` | 2 (0.7%) |  |
| `content/pipe-to-shell` | 1 (0.4%) | 17 (6.3%) |
| `agent/claude-settings` | 1 (0.4%) | 9 (3.3%) |
| `fs/clickable-executable` | 1 (0.4%) | 9 (3.3%) |
| `container/compose-host-access` | 1 (0.4%) | 8 (3.0%) |
| `install/yarn-path` | 1 (0.4%) | 5 (1.9%) |
| `agent/instruction-file` | 1 (0.4%) | 4 (1.5%) |
| `content/obfuscated-js` | 1 (0.4%) | 2 (0.7%) |
| `content/secret-path` | 1 (0.4%) | 2 (0.7%) |
| `install/pnpmfile` | 1 (0.4%) | 1 (0.4%) |
| `run/readme-instructions` | 1 (0.4%) | 1 (0.4%) |
| `container/devcontainer-host-command` | 1 (0.4%) |  |
| `container/devcontainer-lifecycle` | 1 (0.4%) |  |
| `run/pre-post-script` | 1 (0.4%) |  |
| `content/offscreen-code` |  | 16 (5.9%) |
| `agent/mcp-servers` |  | 10 (3.7%) |
| `install/python-index` |  | 9 (3.3%) |
| `text/hidden-unicode` |  | 9 (3.3%) |
| `install/dependency-source` |  | 7 (2.6%) |
| `container/devcontainer-host-access` |  | 5 (1.9%) |
| `git/embedded-bare-repo` |  | 4 (1.5%) |
| `editor/vscode-hides-files` |  | 3 (1.1%) |
| `install/committed-dependencies` |  | 3 (1.1%) |
| `engine/rule-error` |  | 2 (0.7%) |
| `fs/archive-bomb` |  | 2 (0.7%) |
| `install/python-build` |  | 2 (0.7%) |
| `content/env-injection` |  | 1 (0.4%) |
| `editor/vscode-settings-exec` |  | 1 (0.4%) |

The largest groups of `medium` findings are install scripts that run one of the project's own scripts, instructions that pipe a download into a shell, and minified one-line files kept outside a build folder. All three are things a take-home exercise can use against you, which is why they are not graded lower.

## How it stays safe on hostile input

The tool is meant to be pointed at files someone built to cause trouble. These rules are enforced by tests in `test/safety.test.ts`:

- **Nothing from the project is ever run, imported or evaluated.** The source contains no call that starts a process or evaluates text, and a test fails if one is added.
- **Symlinks are never followed.** A link is reported; its target is not read.
- **No network.** The source opens no connection, and the page's content security policy blocks every one.
- **Work is bounded.** There are limits on archive size, entry count, expansion ratio, file size read, line length looked at and findings kept per check. A limit that is hit is reported.
- **Every pattern is linear.** Each regular expression in the code is timed on a megabyte of awkward input and must finish in under 50 ms.
- **Everything from the project is treated as hostile when shown.** Control characters, terminal escape sequences and invisible characters are spelled out, in the terminal and in the page. The page builds its output with text nodes, never with HTML from the project.
- **It reads what the real tool reads.** Settings files are parsed the way the tool that obeys them parses them (comments, duplicate keys, capital letters, UTF-16, YAML merge keys, escaped property names), so a file cannot say one thing to the checker and another to the tool.
- **Archives are read without unpacking.** The zip reader is written for this job: it refuses an archive whose two directory records disagree, and reports entries whose own header disagrees with the directory.

## Supply chain

- The published package has **zero install scripts**.
- It has **three runtime dependencies**, pinned to exact versions: [`jsonc-parser`](https://www.npmjs.com/package/jsonc-parser), [`yaml`](https://www.npmjs.com/package/yaml) and [`smol-toml`](https://www.npmjs.com/package/smol-toml). None of them has dependencies of its own.
- `.npmrc` sets `ignore-scripts=true`, so installing this repository's own development dependencies runs nothing either.
- Both release files are bundled, so using them needs no `npm install` at all.

## Limits

- **The list is of mechanisms this tool knows.** A tool it has no check for can still run something. The checks not yet built are listed below.
- **A lower grade for test data can be abused.** A sender could put a hostile settings file in a folder named `examples` and hope you open that folder. The grade drops one level only, the finding says why, and it does not drop at all when the top-level instructions mention the folder. Read `medium` findings in sub-folders you are asked to work in.
- **Content checks look for known shapes.** They find a download piped into a shell, code pushed off-screen, and common ways of hiding a module name. They do not understand programs. A script that does harm in plain, readable code is not reported, because it does not run by itself: you would have to run it.
- **A parser here can be stricter than the real tool's.** Docker, for one, accepts some YAML that this tool's parser refuses. Such a file is reported as one the tool could not analyse, and a compose file is then read line by line for mounts, privileged mode and shared namespaces, but anything subtler in it is yours to read.
- **Only zip archives and folders.** Tar archives and repository links are not read yet.
- **A folder on disk has already been unpacked.** Checks that need the archive (unsafe entry names, duplicate names, header mismatches) cannot run on it.

### Not built yet

From the planned catalog, in rough order: direnv and mise files, JetBrains and Visual Studio startup settings, Cursor hooks, Codex and Gemini agent settings, agent commands and skills, instructions hidden in Markdown comments, git submodule addresses and hook managers, Cargo build scripts, Composer scripts, Gradle and Maven build extensions, Bundler and Bun settings, lockfiles that point at other hosts, test setup files, process spawning in tool configuration files, binaries in source folders, Office macros, notebook outputs, CI workflows, and Dockerfile downloads.

## Development

```bash
npm ci
```

```bash
npm run verify
```

`verify` type-checks and runs the tests. The code is TypeScript that Node runs directly; there is no compile step for development.

| Command | What it does |
|---|---|
| `npm test` | Unit tests, evasion tests, honest-project tests and the safety tests |
| `npm run stress` | The hostile-input matrix at full size (1 MB per file) |
| `npm run sample` | Builds the sample project and its zip in `sample/` |
| `npm run demo` | Builds two archives to try the checker on, in `sample/`: a small project with one inert example of most things the checker reports, and the same project without them |
| `npm run build` | Builds the page and the bundled command-line tool into `dist/` |
| `node scripts/browser-check.mjs chromium` | Opens the built page in a browser, drops the sample on it, and checks the report and that no request was made |
| `node scripts/screenshots.mjs` | Retakes the pictures in this README, in `docs/screenshots/`, from the built page and the demo archives |
| `npm run fp` | The false-positive run over the repositories in `scripts/fp-repos.txt`, at the commits in `scripts/fp-lock.txt` |

Layout:

| Folder | Contents |
|---|---|
| `src/core` | Types, the engine, text and path helpers, parsers. Web-standard APIs only. |
| `src/rules` | The checks. Web-standard APIs only. |
| `src/inputs` | `zip.ts` (web-standard) and `dir.ts` (Node) |
| `src/report` | Terminal and JSON output |
| `src/cli.ts` | The command line |
| `web/` | The page and its worker |
| `test/` | Tests. `adversarial.ts` holds the hostile-input matrix. |
| `docs/screenshots/` | The pictures in this README |

Only `src/inputs/dir.ts` and `src/cli.ts` may use Node APIs. A test enforces that, which is what lets the same checks run inside the page.

To add a check: write it in `src/rules`, add it to `src/rules/index.ts`, add a path for it to `test/adversarial.ts`, and write three kinds of test: what it must find, how someone would hide that from it, and what honest projects do that it must leave alone.

## Reporting a bypass

A project that runs something by itself without this tool reporting it is the most useful thing you can send. See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE).
