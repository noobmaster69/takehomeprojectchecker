import type { Rule, TreeRule } from "../core/types.ts";
import { claudeProjectSettings, hiddenUnicode, instructionFile, mcpServers } from "./agents.ts";
import { archiveBomb, archiveDuplicateName, archiveHeaderMismatch, archiveUnsafePath } from "./archive.ts";
import { composeHostAccess } from "./compose.ts";
import { envInjection, obfuscatedJs, offscreenCode, pipeToShell, secretPath } from "./content.ts";
import { devcontainerHostAccess, devcontainerHostCommand, devcontainerLifecycle } from "./devcontainer.ts";
import { clickableExecutable, disguisedName, symlinkEscape } from "./fs.ts";
import { dotGitInArchive, embeddedBareRepo, gitConfigExec, gitHooksPresent } from "./git.ts";
import { gradleWrapper } from "./jvm.ts";
import { npmInstallScripts } from "./npm.ts";
import { committedDependencies, dependencySource, npmrc, pnpmfile, prePostScript, yarnPath } from "./packages.ts";
import { pythonBuild, pythonIndex } from "./python.ts";
import { readmeInstructions } from "./readme.ts";
import { vscodeAgentAutoApprove, vscodeAutoTask, vscodeHidesFiles, vscodeSettingsExec } from "./vscode.ts";

/** Every rule ships in this list. Order does not matter; the engine sorts findings. */
export const RULES: Rule[] = [
  // open in an editor
  vscodeAutoTask, vscodeSettingsExec, vscodeHidesFiles, vscodeAgentAutoApprove,
  devcontainerHostCommand, devcontainerLifecycle, devcontainerHostAccess,
  // start an AI coding agent
  claudeProjectSettings, mcpServers, instructionFile, hiddenUnicode,
  // git
  gitConfigExec, gitHooksPresent,
  // install dependencies
  npmInstallScripts, npmrc, yarnPath, pnpmfile, dependencySource, pythonBuild, pythonIndex, gradleWrapper,
  // build, test, run, and content
  prePostScript, readmeInstructions, pipeToShell, offscreenCode, obfuscatedJs, secretPath, envInjection,
  // containers
  composeHostAccess,
];

export const TREE_RULES: TreeRule[] = [
  archiveUnsafePath, archiveDuplicateName, archiveHeaderMismatch, archiveBomb,
  symlinkEscape, clickableExecutable, disguisedName,
  embeddedBareRepo, dotGitInArchive, committedDependencies,
];
