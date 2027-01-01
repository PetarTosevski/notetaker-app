import { createHash } from "node:crypto";
import { join } from "node:path";
import { sessionDir, type SessionsRoot } from "./sessions-folder.js";
import { errorCode, NotetakerError, repairedSegments, speakerLabels, spokenLines, summarizeRecording, type Clock, type ProfileRegistry, type RecordingSummarizer, type SessionStore } from "@notetaker/core";
import { SummaryCommand, type SessionRecord, type SummaryStatus } from "@notetaker/protocol";
import type { SummaryResult } from "../shared/bridge.js";
import { summaryLog } from "./work-log.js";

const LOG = "summary.jsonl";

export type SummaryQuality = "standard" | "best";

export interface SummaryServiceDeps {
  root: SessionsRoot;
  store: Pick<SessionStore, "get" | "putSummary">;
  profiles: ProfileRegistry;
  clock: Clock;
  activeSessionId(): string | undefined;
  /** A new transcript is on its way, and would leave this summary behind. */
  isTranscribing(sessionId: string): boolean;
  /** undefined without a Claude API key. */
  makeSummarizer(quality: SummaryQuality, signal: AbortSignal): Promise<RecordingSummarizer | undefined>;
  publish(status: SummaryStatus): void;
  warn(message: string): void;
}

interface Job {
  sessionId: string;
  progress: number;
  abort: AbortController;
  finished: Promise<void>;
}

/** Writes the summary of a transcribed session, one at a time and only when
 *  asked. Finished steps are kept, so trying again after a failure doesn't
 *  pay for them twice; the old summary stays until the new one is complete. */
export class SummaryService {
  private job: Job | undefined;
  private readonly errors = new Map<string, string>();

  constructor(private readonly deps: SummaryServiceDeps) {}

  async handle(raw: unknown): Promise<SummaryResult> {
    const parsed = SummaryCommand.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    const command = parsed.data;
    try {
      if (command.type === "summary.start") await this.start(command.sessionId, command.quality);
      if (command.type === "summary.stop" && this.job?.sessionId === command.sessionId) await this.shutdown();
      return { ok: true, status: await this.status(command.sessionId) };
    } catch (e) {
      if (e instanceof NotetakerError) return failure(e);
      throw e;
    }
  }

  async shutdown(): Promise<void> {
    this.job?.abort.abort();
    await this.job?.finished;
  }

  isRunningFor(sessionId: string): boolean {
    return this.job?.sessionId === sessionId;
  }

  async idle(): Promise<void> {
    await this.job?.finished;
  }

  // ------------------------------------------------------------- internals

  private async start(sessionId: string, quality: SummaryQuality): Promise<void> {
    if (this.job) throw new NotetakerError("SUMMARY_BUSY");
    if (this.deps.isTranscribing(sessionId)) throw new NotetakerError("TRANSCRIPTION_BUSY");
    const job: Job = { sessionId, progress: 0, abort: new AbortController(), finished: Promise.resolve() };
    this.job = job;
    let record: SessionRecord;
    let summarizer: RecordingSummarizer;
    try {
      record = await this.usable(sessionId);
      const made = await this.deps.makeSummarizer(quality, job.abort.signal);
      if (!made) throw new NotetakerError("SUMMARY_UNAVAILABLE");
      summarizer = made;
      this.deps.profiles.get(record.session.profile);
    } catch (e) {
      this.job = undefined;
      throw e;
    }
    this.errors.delete(sessionId);
    job.finished = this.run(job, record, summarizer)
      .catch((e: unknown) => {
        if (job.abort.signal.aborted) return;
        this.errors.set(sessionId, errorCode(e) ?? "SUMMARY_FAILED");
        // Never the cause's text: it can quote the transcript (rule S5).
        this.deps.warn(`summary: ${errorCode(e) ?? (e instanceof Error ? e.name : "failed")}`);
      })
      .then(async () => {
        this.job = undefined;
        this.deps.publish(await this.status(sessionId));
      });
  }

  private async usable(sessionId: string): Promise<SessionRecord> {
    const record = await this.deps.store.get(sessionId);
    if (!record) throw new NotetakerError("SESSION_NOT_FOUND");
    if (record.segments.length === 0 || this.deps.activeSessionId() === sessionId) throw new NotetakerError("TRANSCRIPT_MISSING");
    return record;
  }

  private async run(job: Job, record: SessionRecord, summarizer: RecordingSummarizer): Promise<void> {
    const { session, speakers, summary } = record;
    // Summarized as it reads with the corrections, when there are any.
    const segments = repairedSegments(record.segments, record.repair);
    const lines = spokenLines(segments, speakerLabels(segments, speakers));
    // `after`: writing it again must not just return the finished steps.
    const input = createHash("sha256").update(JSON.stringify({ lines: lines.map((l) => [l.id, l.who, l.text]), after: summary?.createdAt ?? null })).digest("hex");
    const show = (progress: number) => {
      job.progress = progress;
      this.deps.publish(running(job));
    };
    show(0);
    const result = await summarizeRecording({
      sessionId: session.id,
      lines,
      profile: this.deps.profiles.get(session.profile),
      summarizer,
      clock: this.deps.clock,
      log: await summaryLog.open(join(sessionDir(this.deps.root, session.id), LOG), { schemaVersion: 1, model: summarizer.model, profile: session.profile, input }),
      beforeStep: async () => job.abort.signal.throwIfAborted(),
      onProgress: show,
    });
    job.abort.signal.throwIfAborted();
    await this.deps.store.putSummary(result);
  }

  private async status(sessionId: string): Promise<SummaryStatus> {
    if (this.job?.sessionId === sessionId) return running(this.job);
    const record = await this.deps.store.get(sessionId);
    if (!record) throw new NotetakerError("SESSION_NOT_FOUND");
    const lastError = this.errors.get(sessionId);
    const problem = lastError !== undefined ? { lastError } : {};
    if (record.segments.length === 0 || this.deps.activeSessionId() === sessionId) return { sessionId, state: "none", progress: 0 };
    return record.summary ? { sessionId, state: "done", progress: 1, ...problem } : { sessionId, state: "ready", progress: 0, ...problem };
  }
}

function running(job: Job): SummaryStatus {
  return { sessionId: job.sessionId, state: "running", progress: job.progress };
}

function failure(e: NotetakerError): SummaryResult {
  return { ok: false, code: e.code, message: e.message };
}
