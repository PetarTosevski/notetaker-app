import { createHash } from "node:crypto";
import { join } from "node:path";
import { sessionDir, type SessionsRoot } from "./sessions-folder.js";
import { errorCode, NotetakerError, REPAIR_CHUNK_LINES, REPAIR_CONTEXT_LINES, repairChunks, repairTranscript, speakerLabels, spokenLines, type Clock, type SessionStore, type SpokenLine, type TranscriptRepairer } from "@notetaker/core";
import { RepairCommand, type RepairStatus, type SessionRecord } from "@notetaker/protocol";
import type { RepairResult } from "../shared/bridge.js";
import { repairLog } from "./work-log.js";

const LOG = "repair.jsonl";

export interface RepairServiceDeps {
  root: SessionsRoot;
  store: Pick<SessionStore, "get" | "putRepair">;
  clock: Clock;
  activeSessionId(): string | undefined;
  /** A new transcript or a summary of this session is being made. */
  isBusy(sessionId: string): boolean;
  /** The saved names and words, spelled right. */
  glossary(): Promise<string[]>;
  /** undefined without a Claude API key. */
  makeRepairer(signal: AbortSignal): Promise<TranscriptRepairer | undefined>;
  publish(status: RepairStatus): void;
  warn(message: string): void;
}

interface Job {
  sessionId: string;
  progress: number;
  abort: AbortController;
  finished: Promise<void>;
}

/**
 * Has Claude put right what the speech recognition mis-heard, one session at
 * a time and only when asked. The transcript is not touched (rule 8): the
 * corrected text is stored next to it, by line. Finished stretches are kept,
 * so a stopped repair goes on without paying for them twice, and the old
 * repair stays until the new one is complete.
 */
export class RepairService {
  private job: Job | undefined;
  private readonly errors = new Map<string, string>();

  constructor(private readonly deps: RepairServiceDeps) {}

  async handle(raw: unknown): Promise<RepairResult> {
    const parsed = RepairCommand.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    const command = parsed.data;
    try {
      if (command.type === "repair.start") await this.start(command.sessionId);
      if (command.type === "repair.stop" && this.job?.sessionId === command.sessionId) await this.shutdown();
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

  private async start(sessionId: string): Promise<void> {
    if (this.job) throw new NotetakerError("REPAIR_BUSY");
    if (this.deps.isBusy(sessionId)) throw new NotetakerError("TRANSCRIPTION_BUSY");
    // Claimed before the first await, so two starts can't both run.
    const job: Job = { sessionId, progress: 0, abort: new AbortController(), finished: Promise.resolve() };
    this.job = job;
    let record: SessionRecord;
    let repairer: TranscriptRepairer;
    try {
      record = await this.usable(sessionId);
      const made = await this.deps.makeRepairer(job.abort.signal);
      if (!made) throw new NotetakerError("SUMMARY_UNAVAILABLE");
      repairer = made;
    } catch (e) {
      this.job = undefined;
      throw e;
    }
    this.errors.delete(sessionId);
    job.finished = this.run(job, record, repairer)
      .catch((e: unknown) => {
        if (job.abort.signal.aborted) return;
        this.errors.set(sessionId, errorCode(e) ?? "REPAIR_FAILED");
        // Never the cause's text: it can quote the transcript (rule S5).
        this.deps.warn(`repair: ${errorCode(e) ?? (e instanceof Error ? e.name : "failed")}`);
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

  private async run(job: Job, record: SessionRecord, repairer: TranscriptRepairer): Promise<void> {
    const { session, repair } = record;
    const lines = linesOf(record);
    const glossary = await this.deps.glossary();
    const show = (progress: number) => {
      job.progress = progress;
      this.deps.publish(running(job));
    };
    show(0);
    const result = await repairTranscript({
      sessionId: session.id,
      lines,
      glossary,
      repairer,
      clock: this.deps.clock,
      // `after`: making it again must not just return the finished stretches.
      log: await repairLog.open(this.logPath(session.id), { schemaVersion: 1, model: repairer.model, input: fingerprint(lines, glossary, repair?.createdAt) }),
      beforeStep: async () => job.abort.signal.throwIfAborted(),
      onProgress: show,
    });
    job.abort.signal.throwIfAborted();
    await this.deps.store.putRepair(result);
  }

  private async status(sessionId: string): Promise<RepairStatus> {
    if (this.job?.sessionId === sessionId) return running(this.job);
    const record = await this.deps.store.get(sessionId);
    if (!record) throw new NotetakerError("SESSION_NOT_FOUND");
    const lastError = this.errors.get(sessionId);
    const problem = lastError !== undefined ? { lastError } : {};
    if (record.segments.length === 0 || this.deps.activeSessionId() === sessionId) return { sessionId, state: "none", progress: 0 };
    // A stopped run, of the first repair or of one made again.
    const log = await repairLog.read(this.logPath(sessionId));
    const lines = linesOf(record);
    const chunks = repairChunks(lines).length;
    const mine = log && log.header.input === fingerprint(lines, await this.deps.glossary(), record.repair?.createdAt) ? new Set(log.items.map((s) => s.index).filter((i) => i < chunks)).size : 0;
    if (mine > 0 && mine < chunks) return { sessionId, state: "partial", progress: mine / chunks, ...(record.repair && { changed: record.repair.lines.length }), ...problem };
    return record.repair ? { sessionId, state: "done", progress: 1, changed: record.repair.lines.length, ...problem } : { sessionId, state: "ready", progress: 0, ...problem };
  }

  private logPath(sessionId: string): string {
    return join(sessionDir(this.deps.root, sessionId), LOG);
  }
}

/** Always the lines as they were heard: a repair is never made from a repair. */
function linesOf({ segments, speakers }: SessionRecord): SpokenLine[] {
  return spokenLines(segments, speakerLabels(segments, speakers));
}

function fingerprint(lines: readonly SpokenLine[], glossary: readonly string[], after: number | undefined): string {
  return createHash("sha256")
    .update(JSON.stringify({ lines: lines.map((l) => [l.id, l.who, l.text]), glossary, cut: [REPAIR_CHUNK_LINES, REPAIR_CONTEXT_LINES], after: after ?? null }))
    .digest("hex");
}

function running(job: Job): RepairStatus {
  return { sessionId: job.sessionId, state: "running", progress: job.progress };
}

function failure(e: NotetakerError): RepairResult {
  return { ok: false, code: e.code, message: e.message };
}
