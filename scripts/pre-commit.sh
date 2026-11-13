#!/usr/bin/env sh
# Pre-commit quality gate (rule T1 in docs/best-practices.md): ESLint on the
# staged JS/TS files, then the workspace typecheck. Tests stay in `pnpm check`.
# Called from .beads/hooks/pre-commit (core.hooksPath, set by `pnpm install`).
#
# Skip once: git commit --no-verify   (or SKIP_PRE_COMMIT=1 git commit ...)
set -eu

if [ "${SKIP_PRE_COMMIT:-}" = "1" ]; then
  exit 0
fi

cd "$(git rev-parse --show-toplevel)"

if [ ! -x node_modules/.bin/eslint ]; then
  echo "pre-commit: dependencies missing; run \`pnpm install\` (skipping checks)." >&2
  exit 0
fi

staged=$(git diff --cached --name-only --diff-filter=ACMR -- \
  '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs')

if [ -n "$staged" ]; then
  echo "pre-commit: eslint ($(printf '%s\n' "$staged" | wc -l | tr -d ' ') staged file(s))" >&2
  # Checks the working-tree copy of each staged file.
  printf '%s\n' "$staged" | tr '\n' '\0' |
    xargs -0 node_modules/.bin/eslint --no-warn-ignored --
fi

if git diff --cached --quiet -- '*.ts' '*.tsx' '*.json'; then
  exit 0
fi
echo "pre-commit: typecheck" >&2
pnpm --silent run typecheck
