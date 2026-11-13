import type { NoteSection, NotetakerEvent, Summary } from "@notetaker/protocol";
import { errorCode } from "./errors.js";
import type { Clock } from "./ports.js";
import { normalizeSections, type Summarizer, type SummaryProfile } from "./summarizer.js";
import type { TranscriptStore } from "./transcript-store.js";

export interface SessionNotesDeps {
  summarizer: Summarizer;
  profile: SummaryProfile;
  clock: Clock;
  /** Delivers notes.updated, summary.ready and non-fatal error events. */
  emit(event: NotetakerEvent): void;
  /** Minimum time between rolling-notes passes. */
  intervalMs?: number;
}

export const DEFAULT_NOTES_INTERVAL_MS = 3 * 60_000;

/**
 * Rolling notes and the final summary for one session (rule A2: the
 * session doesn't summarize; this subscribes to its events). Notes are a
 * derived view of the append-only transcript (rule 8): each pass sends the
 * previous notes plus only the segments since, and publishes a full
 * replacement. A failed pass emits a non-fatal SUMMARY_FAILED and is retried
 * on the next interval; the transcript is never affected.
 *
 * Passes run when a final segment arrives or `tick()` is called (the host's
 * timer) and the interval has passed. The final summary runs when the
 * session ends or fails.
 */
export class SessionNotes {
  private sections: NoteSection[] = [];
  private version = 0;
  /** Highest seq the notes cover; -1 = none. */
  private coveredSeq = -1;
  private lastPassAt: number;
  private work: Promise<void> = Promise.resolve();
  private running = false;
  private finished = false;
  private summary: Summary | undefined;
  private readonly intervalMs: number;

  constructor(
    private readonly sessionId: string,
    private readonly transcript: TranscriptStore,
    private readonly deps: SessionNotesDeps,
  ) {
    this.intervalMs = deps.intervalMs ?? DEFAULT_NOTES_INTERVAL_MS;
    this.lastPassAt = deps.clock.now();
  }

  /** Feed every event of the session (pass this to `session.subscribe`). */
  handle(event: NotetakerEvent): void {
    if (event.sessionId !== this.sessionId) return;
    switch (event.type) {
      case "session.started":
        this.lastPassAt = this.deps.clock.now();
        break;
      case "segment.final":
        void this.tick();
        break;
      case "session.ended":
        void this.finish();
        break;
      case "error":
        if (event.fatal) void this.finish();
        break;
      default:
        break;
    }
  }

  /** Runs a rolling-notes pass if the interval has passed and there is new
   *  transcript. Never rejects. */
  tick(): Promise<void> {
    if (this.finished || this.running) return this.work;
    if (this.deps.clock.now() - this.lastPassAt < this.intervalMs) return this.work;
    if (this.transcript.since(this.coveredSeq).length === 0) return this.work;
    this.lastPassAt = this.deps.clock.now();
    return this.enqueue(() => this.updatePass());
  }

  /** Writes the final summary once (after any pass in flight). Resolves to
   *  the summary, or undefined when there was nothing to summarize or it
   *  failed (a SUMMARY_FAILED error was emitted; call `retrySummary`). */
  finish(): Promise<Summary | undefined> {
    if (this.finished) return this.work.then(() => this.summary);
    this.finished = true;
    return this.enqueue(() => this.summaryPass()).then(() => this.summary);
  }

  /** Tries the final summary again after it failed. */
  retrySummary(): Promise<Summary | undefined> {
    if (!this.finished || this.summary) return this.work.then(() => this.summary);
    return this.enqueue(() => this.summaryPass()).then(() => this.summary);
  }

  /** Resolves once no pass is running (for shutdown and tests). */
  idle(): Promise<void> {
    return this.work;
  }

  currentSections(): readonly NoteSection[] {
    return this.sections;
  }

  finalSummary(): Summary | undefined {
    return this.summary;
  }

  // ------------------------------------------------------------- internals

  /** Marks the pass as running from the moment it is queued, so events
   *  arriving before it starts don't queue a second one. */
  private enqueue(pass: () => Promise<void>): Promise<void> {
    this.running = true;
    this.work = this.work.then(async () => {
      try {
        await pass();
      } finally {
        this.running = false;
      }
    });
    return this.work;
  }

  private async updatePass(): Promise<void> {
    const segments = this.transcript.since(this.coveredSeq);
    const last = segments.at(-1);
    if (!last) return;
    let sections: NoteSection[];
    try {
      sections = await this.deps.summarizer.updateNotes({
        profile: this.deps.profile,
        previous: this.sections,
        segments,
      });
    } catch (e) {
      this.reportFailure(e);
      return;
    }
    this.sections = normalizeSections(this.deps.profile, sections, this.knownIds());
    this.coveredSeq = last.seq;
    this.version += 1;
    const at = this.deps.clock.now();
    this.deps.emit({
      type: "notes.updated",
      sessionId: this.sessionId,
      at,
      notes: {
        sessionId: this.sessionId,
        version: this.version,
        coversThroughSeq: this.coveredSeq,
        sections: this.sections,
        createdAt: at,
      },
    });
  }

  private async summaryPass(): Promise<void> {
    if (this.summary) return;
    const segments = this.transcript.since(this.coveredSeq);
    if (segments.length === 0 && this.version === 0) return; // nothing was said
    let draft;
    try {
      draft = await this.deps.summarizer.summarize({
        profile: this.deps.profile,
        previous: this.sections,
        segments,
      });
    } catch (e) {
      this.reportFailure(e);
      return;
    }
    const at = this.deps.clock.now();
    this.sections = normalizeSections(this.deps.profile, draft.sections, this.knownIds());
    this.coveredSeq = this.transcript.nextSeq - 1;
    this.summary = { sessionId: this.sessionId, overview: draft.overview.trim(), sections: this.sections, createdAt: at };
    this.deps.emit({ type: "summary.ready", sessionId: this.sessionId, at, summary: this.summary });
  }

  private knownIds(): Set<string> {
    return new Set(this.transcript.all().map((s) => s.id));
  }

  /** Expected failures keep their code (e.g. SUMMARY_UNAVAILABLE); anything
   *  else from the backend is a SUMMARY_FAILED the next pass retries. */
  private reportFailure(e: unknown): void {
    const code = errorCode(e) ?? "SUMMARY_FAILED";
    const message = e instanceof Error ? e.message : String(e);
    this.deps.emit({ type: "error", sessionId: this.sessionId, at: this.deps.clock.now(), code, message, fatal: false });
  }
}
