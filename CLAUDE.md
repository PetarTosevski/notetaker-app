# CLAUDE.md

The full project instructions are in `AGENTS.md`; read it before any task.
The rulebook is `docs/best-practices.md`; read the sections that apply before
changing code.

## Binding rules (copy of AGENTS.md; keep identical)

1. `packages/protocol` depends on zod only; `packages/core` never imports Electron, React or Node-only UI code. Hosts (desktop app, integrations) depend on core, never the other way round.
2. Core depends on interfaces (`SttEngine`, `Clock`, `IdGenerator`, later `Summarizer`, `AudioStore`, `Integration`), passed in by a composition root. No `Date.now()`, no global singletons in core.
3. New engines, profiles and integrations are added as new modules implementing an interface, never by adding a `switch` or `if (engine === ...)` to core.
4. Every `SttEngine` passes `describeSttEngineContract`; every `Integration` will pass its contract suite. One suite per interface, shared by all implementations.
5. Expected failures throw `NotetakerError` with a code from `packages/core/src/errors.ts` (one `as const` object per domain). Programming errors are never wrapped. Tests and UI check the code, never the message text.
6. Validate every input that crosses a process or network boundary with the zod schemas in `packages/protocol`: local-API commands, IPC from the renderer, data from integrations, files read from disk.
7. Persisted data (session files, outbox rows, settings) carries `schemaVersion`; readers dispatch on it. Change a shape by widen → migrate → narrow.
8. Transcripts are append-only. Corrections are new events, never silent edits; derived views (notes, summaries) are recomputed from the record.
9. Secrets (Claude API key, Microsoft tokens, pairing tokens) live in the Electron main process, stored with `safeStorage`; never in the renderer, logs or events. Store only a hash of a token you hand out.
10. The local API listens on `127.0.0.1` only and requires a pairing token plus an Origin allowlist. Remote integrations get scoped, revocable tokens.
11. Delivery to integrations goes through a durable outbox with idempotency keys, so a retry never duplicates notes on the other side.
12. Strict TypeScript plus the typed lint rules (`no-floating-promises`, `no-misused-promises`, `switch-exhaustiveness-check`). Lint and typecheck errors block a change.
13. Run `pnpm check` (lint, typecheck, tests) before calling any task done; coverage thresholds are only raised.
14. Dependencies: pinned exact versions published ≥ 2 weeks ago (`minimumReleaseAge`); ask before adding a dependency, service or framework.
15. Work in tracer bullets tracked in beads: each issue is a thin end-to-end slice with acceptance criteria, and it is done only when they pass.

## Project rules (copy of AGENTS.md; keep identical)

- **Commits:** commit after every finished change (`pnpm check` green), without asking, one focused commit per change (W5, user decision 2026-11-13). The author is petar (the existing git config). Never add a `Co-Authored-By` trailer; the `commit-msg` hook rejects it (W4).
- **Pushing:** never push (git or `bd dolt push`) unless the user asks.
- These override the conservative commit default in the beads block below.

## Commands

```bash
pnpm check            # lint + typecheck + knip + tests: run before calling anything done
pnpm test:coverage
```

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:1105d646 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/core-concepts/sync-concepts.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->
