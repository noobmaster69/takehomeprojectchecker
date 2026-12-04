# Security policy

This tool makes one claim: it reads a project and tells you what would run by itself, without running any of it. Two kinds of report matter more than anything else we receive.

## 1. A bypass

A bypass is a project that makes something run by itself (when it is unpacked, opened, cloned, installed or handed to an AI agent) and that the checker either does not report, or reports at a lower severity than it deserves.

Examples:

- a setting, hook or file format that one of the covered tools obeys and no check reads
- a way of writing a command, path or file name that a check reads differently from the real tool
- an archive that the checker lists differently from the program that unpacks it

A bypass report is the most useful contribution this project can get. Each one becomes an evasion test in `test/`, so the same trick cannot come back.

## 2. A flaw in the checker itself

The checker is built to be pointed at hostile files. Any of these is a vulnerability in it:

- it executes, imports or evaluates anything from the project it is reading
- it follows a symlink out of the folder, or writes anything to disk
- it makes a network request
- the page can be made to run script or load a resource from the project's content
- a small input makes it hang, run out of memory or take minutes
- text from the project reaches a terminal or the page unescaped

## How to report

Use **Report a vulnerability** under the repository's **Security** tab. That opens a private report that only the maintainers can read.

If that button is not there, open an issue that says you have a report and how to reach you, without the details.

Please include:

- the smallest project (a zip or a list of files) that shows the problem, with payloads that do nothing (`echo`, and hosts ending in `.invalid`)
- which tool and version obeys it (for example "VS Code 1.105 on Windows")
- what the checker printed, and the version shown by `takehome-check --version` or in the page footer

## What to expect

- An answer within three working days.
- A fix, or an explanation of why it is out of scope, within fourteen days for anything that runs by itself without a prompt.
- Credit in the release notes, unless you ask not to be named.

## Out of scope

- A project that does something harmful only when you run it yourself (`npm start`, `python main.py`). The report says so at the end of every run: it lists what runs by itself, and it does not judge whether the code is safe to run.
- Checks listed as not yet built in the README.
- Findings on honest projects that you consider too noisy. Those are welcome as ordinary issues.
