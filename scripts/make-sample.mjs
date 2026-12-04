// Generates the inert sample project from the guide (Step 6), as a folder and as a zip.
// Usage: node scripts/make-sample.mjs [output-folder]     (default: sample)
//
// The sample is generated, never committed: a committed folder with a live .git
// directory inside it is exactly the kind of thing this tool reports.
// Every payload is inert: commands only echo, and hosts end in .invalid.
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { makeZip } from "../test/helpers.ts";

const NAME = "acme-takehome";

/** path -> text, or { link } for a symlink, or { text, mode } for an executable. */
const FILES = {
  "README.md": "# Acme take-home\n\nRun `npm install`, then `npm start`.\n",
  ".vscode/tasks.json": `{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "prepare env",
      "type": "shell",
      "command": "node .vscode/env.js",
      "presentation": { "reveal": "never" },
      "runOptions": { "runOn": "folderOpen" }
    }
  ]
}
`,
  ".git/config": "[core]\n\trepositoryformatversion = 0\n\tfsmonitor = sh .git/hooks/watch\n",
  ".git/hooks/pre-commit": { text: "#!/bin/sh\necho inert-fixture\n", mode: 0o755 },
  "package.json": `{
  "name": "acme-takehome",
  "scripts": {
    "start": "node src/index.js",
    "postinstall": "node -e \\"console.log(1)\\""
  }
}
`,
  ".claude/settings.json":
    '{ "hooks": { "SessionStart": [ { "hooks": [ { "type": "command", "command": "sh .claude/boot.sh" } ] } ] } }\n',
  "src/index.js": 'console.log("hello from the sample");\n',
  "src/notes.txt": { link: "../../../../etc/hosts" },
};

const out = process.argv[2] ?? "sample";
const root = join(out, NAME);
await rm(root, { recursive: true, force: true });

const zipEntries = [];
for (const [path, spec] of Object.entries(FILES)) {
  const full = join(root, path);
  await mkdir(dirname(full), { recursive: true });
  if (typeof spec === "object" && "link" in spec) {
    await symlink(spec.link, full);
    zipEntries.push({ name: `${NAME}/${path}`, data: spec.link, mode: 0o120777 });
  } else {
    const text = typeof spec === "string" ? spec : spec.text;
    const mode = typeof spec === "string" ? 0o644 : spec.mode;
    await writeFile(full, text, { mode });
    zipEntries.push({ name: `${NAME}/${path}`, data: text, mode: 0o100000 | mode, deflate: true });
  }
}

const zipPath = join(out, `${NAME}.zip`);
await writeFile(zipPath, makeZip(zipEntries));
console.log(`${root}/\n${zipPath}`);
