import type { Rule, TreeRule } from "../core/types.ts";
import { symlinkEscape } from "./fs.ts";
import { claudeProjectSettings, hiddenUnicode } from "./agents.ts";
import { embeddedBareRepo, gitConfigExec, gitHooksPresent } from "./git.ts";
import { npmInstallScripts } from "./npm.ts";
import { vscodeAutoTask } from "./vscode.ts";

/** Every rule ships in this list. Order does not matter; the engine sorts findings. */
export const RULES: Rule[] = [vscodeAutoTask, gitConfigExec, gitHooksPresent, npmInstallScripts, claudeProjectSettings, hiddenUnicode];

export const TREE_RULES: TreeRule[] = [symlinkEscape, embeddedBareRepo];
