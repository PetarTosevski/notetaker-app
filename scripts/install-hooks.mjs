// `prepare` script: points git at the tracked hooks in .beads/hooks (beads
// integration, scripts/pre-commit.sh, scripts/commit-msg.sh). The path is
// relative so it survives moving or renaming the checkout. No-op outside a
// git checkout or in CI.
import { execFileSync } from "node:child_process";
import console from "node:console";
import process from "node:process";

const HOOKS_PATH = ".beads/hooks";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

if (!process.env.CI) {
  try {
    git("rev-parse", "--git-dir");
    let current = "";
    try {
      current = git("config", "--get", "core.hooksPath");
    } catch {
      // unset
    }
    if (current !== HOOKS_PATH) {
      git("config", "core.hooksPath", HOOKS_PATH);
      console.log(`git hooks: core.hooksPath set to ${HOOKS_PATH}${current ? ` (was ${current})` : ""}`);
    }
  } catch {
    // Not a git checkout: nothing to install.
  }
}
