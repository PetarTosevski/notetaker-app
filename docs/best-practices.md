# Best practices (binding)

Adapted on 2026-11-13 from the rulebooks of the user's other projects:
dualityheart (`daggerheart-campaign-manager/docs/best-practices.md`,
`AGENTS.md`, `docs/workflow.md`) and Matière Atelier (`CLAUDE.md`). Their
Convex-, Next.js- and storefront-specific rules are left out. What remains is
written for a TypeScript monorepo with an Electron app.

Each rule gives the rule, then **Why** and **Enforced by**. Where a tool does
not enforce a rule yet, review does, and the rule says so.

## Top rules (copied into AGENTS.md)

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

---

## A. Architecture (SOLID)

**A1. Layers point one way: `protocol` ← `core` ← hosts (`apps/desktop`, `packages/integrations/*`).** `protocol` imports only zod; `core` imports only `protocol` and platform-neutral code.
Why: the engine must run in the desktop app, in tests and later in other hosts (a CLI, a server) without dragging Electron along. The dualityheart rule "domain code must not import React/Next" is the same idea. · Enforced by: `no-restricted-imports` blocks in `eslint.config.mjs`.

**A2. Single responsibility per module.** `RecordingSession` runs the state machine and turns engine results into events. It does not summarize, store audio or deliver to integrations; those subscribe to its events.
Why: each part can be replaced or tested alone, and files stay small. · Enforced by: review; logic files stay under 800 lines (dualityheart CH9).

**A3. Dependency inversion through small ports.** Core receives its collaborators (`SttEngine`, `Clock`, `IdGenerator`, …) as constructor arguments. Only a composition root (the desktop main process, a test) creates real ones.
Why: deterministic tests (the dualityheart "no `Date.now()` in queries / tests" rules) and swappable backends (Matière's `lib/storage.ts`, "so it can move to S3 or R2 later"). · Enforced by: `no-restricted-properties` on `Date.now` + review.

**A4. Substitutable implementations (Liskov): every implementation of a port passes that port's contract suite** (`@notetaker/core/testing`).
Why: the session must treat Whisper, Deepgram and the fake engine identically; a contract suite is the executable definition of "identically". · Enforced by: each engine's test file calls `describeSttEngineContract`.

**A5. Open for extension: engines, summary profiles and integrations register as modules.** Core never branches on an engine or integration id.
Why: adding "Deepgram" or "Notion integration" should not touch, or risk breaking, the engine. · Enforced by: review.

**A6. Interface segregation: ports stay minimal.** An integration that only wants the final summary implements `onSummary` and nothing else (optional hooks), and a UI that only shows the transcript subscribes to events instead of reaching into the session.
Why: fat interfaces force stub code and couple consumers to things they don't use. · Enforced by: review.

**A7. One source of truth per rule or constant** (Matière's "all price display goes through `getPriceView`"; dualityheart CH5/CH7). Status transitions live in one table (`TRANSITIONS`); sample rates, limits and error codes are defined once and imported.
Why: duplicated rules drift. · Enforced by: review.

## C. Code

**C1. Strict TypeScript: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns`, `noImplicitOverride`, `noFallthroughCasesInSwitch`.**
Why: indexing and optional fields are where `undefined` bugs come from. · Enforced by: `tsconfig.base.json` + `pnpm typecheck`.

**C2. Typed lint: `no-floating-promises`, `no-misused-promises`, `switch-exhaustiveness-check`, `no-unnecessary-type-assertion`, `consistent-type-imports`.**
Why: these caught real bugs in both other projects. · Enforced by: `eslint.config.mjs`.

**C3. No `any`, and no `as` casts on external data: parse it with a zod schema instead.**
Why: an unchecked cast lets bad data reach engine code. · Enforced by: `@typescript-eslint/recommended-type-checked` + review.

**C4. Engine code is deterministic: time from `Clock`, ids from `IdGenerator`, no hidden globals.**
Why: replayable tests and reproducible sessions. · Enforced by: lint (`Date.now`) + review.

**C5. Await every promise; a listener or integration failure must never crash the session.** The session isolates listener errors.
Why: a crashing plugin should not lose the meeting. · Enforced by: `no-floating-promises` + `session.test.ts`.

**C6. Store canonical values, derive display** (dualityheart data rule): offsets in ms, epoch ms, enum codes; format (`formatOffset`) at the edge.
Why: display formats change; stored data shouldn't have to. · Enforced by: review.

## E. Errors

**E1. Expected failures throw `NotetakerError(code)`. Codes live in `packages/core/src/errors.ts`, one `as const satisfies Record<string, string>` object per domain, code → default message.** Errors crossing the protocol are `{ code, message, fatal }` events.
Why: codes are the contract between engine, UI and integrations; messages are copy and may change (dualityheart CF13/TE1). · Enforced by: typecheck (`NotetakerErrorCode` union) + review.

**E2. Wrap only known, expected failures. Let `TypeError`s and broken invariants throw as bugs.**
Why: a bug shown as "Something went wrong" is a bug nobody fixes (dualityheart CF14). · Enforced by: review.

**E3. Tests assert `errorCode(e)`, never message text.** · Enforced by: review.

## D. Data

**D1. Validate at every boundary with the protocol's zod schemas** (Matière: "Validate every input on the server with Zod"). · Enforced by: review; IPC and local-API handlers parse before use.

**D2. Every persisted document carries `schemaVersion`; readers dispatch on it; shapes change by widen → migrate → narrow** (dualityheart CD3/CD4). · Enforced by: review + a migration test per version bump.

**D3. Transcripts are append-only; `seq` is gap-free per session.** Corrections and speaker renames are recorded as new events (dualityheart "prefer compensating events over silent history edits"). · Enforced by: `TranscriptStore.appendFinal` + tests.

**D4. Retention is explicit.** Every store that only grows (outbox, logs, local audio awaiting upload) has a cleanup rule, and local audio is deleted only after a verified OneDrive upload. · Enforced by: tests in the storage tracer.

**D5. Money-style precision rule for time:** offsets are integer milliseconds, never floats or formatted strings. · Enforced by: `OffsetMs` schema.

## S. Security and privacy

**S1. Secrets stay in the main process**, encrypted with Electron `safeStorage`. The renderer gets only what it displays (Matière: "never pass a whole Artwork to a client component"; dualityheart: "secrets never behind `NEXT_PUBLIC_`"). · Enforced by: review; `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.

**S2. Tokens we issue are stored as SHA-256 hashes**, are scoped (one campaign / workspace) and revocable (Matière reset links, dualityheart idempotency hashes). · Enforced by: review + tests.

**S3. The local API binds to `127.0.0.1`, checks a pairing token and an Origin allowlist, and rate-limits pairing attempts.** Hiding a port is not security (Matière: "Being unlinked is not security"). · Enforced by: tests in the local-API tracer.

**S4. Recording is visible and consented:** a persistent "recording" indicator, and integrations can show it to participants. · Enforced by: review.

**S5. Logs never contain transcript text, tokens or API keys.** · Enforced by: review.

## Q. Testing

**Q1. Unit-test pure logic and every zod schema** (dualityheart TE12). · Enforced by: review.

**Q2. One contract suite per port, run by every implementation** (A4).

**Q3. Use fakes at the ports (`FakeSttEngine`, `ManualClock`, `SequentialIds`), never time-based sleeps or real network in unit tests.** · Enforced by: review.

**Q4. Every event emitted in tests is parsed with the protocol schema**, so the engine can't drift from the contract. · Enforced by: `session.test.ts`.

**Q5. Coverage thresholds on `packages/*/src` (`pnpm test:coverage`), only ever raised** (dualityheart TE14). · Enforced by: `vitest.config.ts` thresholds.

**Q6. Test a screen the way it is used**: a `*.test.tsx` file that starts with `// @vitest-environment jsdom`, renders the component with Testing Library, finds things by role and name, and replaces `window.notetaker` with `stubBridge` (`apps/desktop/test/bridge-stub.ts`). Logic stays in plain `.ts` files with their own tests (Q1); the screen test covers what only shows once it is rendered. · Enforced by: review. Example: `summary-page.test.tsx`.

## T. Tooling and dependencies

**T1. `pnpm check` = lint + typecheck + knip + tests, green before any task is called done** (both projects). · Enforced by: definition of done; the pre-commit hook (`scripts/pre-commit.sh`, installed by `pnpm install`) runs ESLint on staged files and the typecheck. Skip once with `git commit --no-verify`.

**T2. New lint rules land as warnings and become errors once clean** (dualityheart CH4).

**T3. Exact versions, ≥ 2 weeks old** (`minimumReleaseAge: 20160`); pick an older version rather than adding an exclusion. Ask before adding any dependency, service or framework (both projects). · Enforced by: `pnpm-workspace.yaml` + review.

**T4. `AGENTS.md` is the authoritative agent file; `CLAUDE.md` points to it and repeats the top rules** (dualityheart CH10). Update docs when commands, structure or decisions change (Matière). · Enforced by: review.

**T5. No unused files, exports or dependencies** (dualityheart CH8): what nothing uses is deleted, not kept for later. · Enforced by: knip (`knip.jsonc`), part of `pnpm check`. A file loaded only at run time is listed there as an entry, with the reason.

## W. Workflow

**W1. Tracer bullets:** each beads issue is a thin slice that works end to end, with acceptance criteria in its description, and it is closed only when they pass (dualityheart `docs/workflow.md`). Parallel agent work uses git worktrees with exclusive file ownership per issue.

**W2. Stay inside the current issue.** Ask before building features outside it (Matière "stay inside the current phase").

**W3. Decisions are recorded with a date** in `ARCHITECTURE.md` (Matière "Decided" list) or with `bd decision`.

**W4. Commits are authored by petar (the existing git config) and never carry a `Co-Authored-By` trailer** (user decision 2026-11-13, same rule as dualityheart and Matière).
Why: the user's projects deploy through Vercel Hobby, which blocks commits with a co-author it can't match to the account; one rule across all repos. · Enforced by: `.beads/hooks/commit-msg` → `scripts/commit-msg.sh` rejects the commit.

**W5. Commit after every finished change, without asking** (user decision 2026-11-13, Matière's standing rule). A change is finished when `pnpm check` is green. One focused commit per change; pushing (git or `bd dolt push`) still needs the user's go-ahead.
Why: small commits are easy to review and revert, and work is never left uncommitted between sessions. · Enforced by: review.
