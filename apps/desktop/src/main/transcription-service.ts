import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BATCH_SAMPLE_RATE,
  errorCode,
  NO_STT_ENGINE,
  NotetakerError,
  transcribeRecording,
  type BatchTranscriber,
  type RecordingSource,
  type SessionStore,
  type TranscriptLine,
} from "@notetaker/core";
import { TranscriptionCommand, type RecordingPart, type Session, type SessionRecord, type TranscriptionStatus } from "@notetaker/protocol";
import type { TranscriptionResult } from "../shared/bridge.js";
import type { RecordingStore } from "./recording-store.js";
import { openLog, readLog } from "./transcription-log.js";
import { sliceWebm } from "./webm.js";

const LOG = "transcription.jsonl";
const SLICE_MS = 120_000;
const WAIT_MS = 5_000;
/** Suggested when neither the session nor earlier work names a language. */
const SUGGESTED = ["mk"];

export interface TranscriptionServiceDeps {
  /** The sessions folder. */
  root: string;
  recordings: Pick<RecordingStore, "get" | "path">;
  store: Pick<SessionStore, "get" | "appendSegment" | "putSession">;
  /** The session being recorded: it can't be transcribed yet, and while
   *  there is one the job waits, so it never competes with a recording. */
  activeSessionId(): string | undefined;
  /** A short WebM file to 16 kHz mono PCM. */
  decode(webm: Buffer): Promise<Int16Array>;
  /** The model and languages that would be used, if one is installed. */
  locate(languages: readonly string[]): { model: string; languages: readonly string[] } | undefined;
  open(languages: readonly string[]): Promise<{ transcriber: BatchTranscriber; close(): Promise<void> }>;
  delay(ms: number): Promise<void>;
  publish(status: TranscriptionStatus): void;
  warn(message: string): void;
}

interface Job {
  sessionId: string;
  progress: number;
  model: string;
  languages: string[];
  stopped: boolean;
  /** Kills the engine, which ends the clip it is working on. */
  close: (() => Promise<void>) | undefined;
  finished: Promise<void>;
}

/**
 * Turns stored recordings into transcripts, one at a time. Finished clips
 * are kept in transcription.jsonl, so a job that was stopped, or killed with
 * the app, goes on where it was. The transcript itself is written at the
 * end, in time order (rule 8: append-only).
 */
export class TranscriptionService {
  private job: Job | undefined;
  private readonly errors = new Map<string, string>();

  constructor(private readonly deps: TranscriptionServiceDeps) {}

  async handle(raw: unknown): Promise<TranscriptionResult> {
    const parsed = TranscriptionCommand.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    const command = parsed.data;
    try {
      switch (command.type) {
        case "transcription.status":
          break;
        case "transcription.start":
          await this.start(command.sessionId, command.languages);
          break;
        case "transcription.stop":
          if (this.job?.sessionId === command.sessionId) await this.shutdown();
          break;
      }
      return { ok: true, status: await this.status(command.sessionId) };
    } catch (e) {
      if (e instanceof NotetakerError) return failure(e);
      throw e;
    }
  }

  /** Stops the running job; its finished clips are kept. */
  async shutdown(): Promise<void> {
    const job = this.job;
    if (!job) return;
    job.stopped = true;
    await job.close?.();
    await job.finished;
  }

  /** Resolves when no job is running. */
  async idle(): Promise<void> {
    await this.job?.finished;
  }

  // ------------------------------------------------------------- internals

  private async start(sessionId: string, languages: string[]): Promise<void> {
    if (this.job) throw new NotetakerError("TRANSCRIPTION_BUSY");
    const found = this.deps.locate(languages);
    if (!found) throw new NotetakerError("STT_ENGINE_MISSING");
    // Claimed before the first await, so two starts can't both run.
    const job: Job = { sessionId, progress: 0, model: found.model, languages: [...found.languages], stopped: false, close: undefined, finished: Promise.resolve() };
    this.job = job;
    let work: { record: SessionRecord; parts: RecordingPart[] };
    try {
      work = await this.usable(sessionId);
    } catch (e) {
      this.job = undefined;
      throw e;
    }
    this.errors.delete(sessionId);
    job.finished = this.run(job, languages, work.record, work.parts)
      .catch((e: unknown) => {
        if (job.stopped) return;
        this.errors.set(sessionId, errorCode(e) ?? "TRANSCRIPTION_FAILED");
        this.deps.warn(`transcription: ${describe(e)}`);
      })
      .then(async () => {
        this.job = undefined;
        this.deps.publish(await this.status(sessionId));
      });
  }

  private async usable(sessionId: string): Promise<{ record: SessionRecord; parts: RecordingPart[] }> {
    const record = await this.deps.store.get(sessionId);
    if (!record) throw new NotetakerError("SESSION_NOT_FOUND");
    if (record.session.sttEngine !== NO_STT_ENGINE) throw new NotetakerError("TRANSCRIPTION_EXISTS");
    const parts = await this.parts(sessionId);
    if (parts.length === 0) throw new NotetakerError("RECORDING_NOT_FOUND");
    return { record, parts };
  }

  /** Complete parts; none while the session is still being recorded. */
  private async parts(sessionId: string): Promise<RecordingPart[]> {
    if (this.deps.activeSessionId() === sessionId) return [];
    const parts = (await this.deps.recordings.get(sessionId)) ?? [];
    return parts.some((p) => p.status === "open") ? [] : parts.filter((p) => p.status === "ready");
  }

  private async run(job: Job, languages: string[], record: SessionRecord, parts: RecordingPart[]): Promise<void> {
    const { session } = record;
    this.publishProgress(job);
    const engine = await this.deps.open(languages).catch((cause: unknown) => {
      throw cause instanceof NotetakerError ? cause : new NotetakerError("STT_OPEN_FAILED", undefined, { cause });
    });
    job.close = () => engine.close();
    try {
      if (job.stopped) return;
      const log = await openLog(this.logPath(session.id), { schemaVersion: 1, engine: engine.transcriber.id, model: job.model, languages: job.languages });
      const lines = await transcribeRecording({
        source: this.source(session, parts),
        transcriber: engine.transcriber,
        log,
        languages: job.languages,
        beforeClip: async () => {
          while (!job.stopped && this.deps.activeSessionId() !== undefined) await this.deps.delay(WAIT_MS);
          if (job.stopped) throw new Error("stopped");
        },
        onProgress: (done, total) => {
          job.progress = total === 0 ? 1 : done / total;
          this.publishProgress(job);
        },
      });
      await this.save(record, parts, lines, engine.transcriber.id, job.model);
    } finally {
      await engine.close();
    }
  }

  private source(session: Session, parts: RecordingPart[]): RecordingSource {
    const files = new Map(parts.map((p) => [p.id, p]));
    const start = session.startedAt ?? session.createdAt;
    return {
      parts: parts.map((p) => ({ id: p.id, channel: p.channel, startMs: Math.max(0, p.startedAt - start), durationMs: p.durationMs ?? 0 })),
      pcm: (part) => this.pcm(this.deps.recordings.path(session.id, files.get(part.id)!)),
    };
  }

  /** The part's audio. Each slice is placed at its own time, so rounding in
   *  the decoder can't add up over hours. */
  private async *pcm(path: string): AsyncGenerator<Int16Array> {
    const slices = sliceWebm(await readFile(path), SLICE_MS);
    let at = 0;
    for (const [i, slice] of slices.entries()) {
      const samples = await this.deps.decode(slice.bytes);
      const next = slices[i + 1];
      const wanted = next ? toSamples(next.startMs) - at : samples.length;
      if (wanted <= samples.length) yield samples.subarray(0, wanted);
      else {
        yield samples;
        yield new Int16Array(wanted - samples.length);
      }
      at += wanted;
    }
  }

  /** Writes the transcript. Ids and order come from the finished work log,
   *  so after a crash in here the next run adds only what is missing. */
  private async save({ session, segments }: SessionRecord, parts: RecordingPart[], lines: TranscriptLine[], engine: string, model: string): Promise<void> {
    for (let seq = segments.length; seq < lines.length; seq++) {
      const { language, ...line } = lines[seq]!;
      await this.deps.store.appendSegment({ id: `${session.id}_seg_${seq}`, sessionId: session.id, seq, ...line, ...(language !== undefined && { language }) });
    }
    const last = parts.at(-1)!;
    // An interrupted session is complete now: its recording is all there is.
    await this.deps.store.putSession({ ...session, status: "done", endedAt: session.endedAt ?? last.startedAt + (last.durationMs ?? 0), sttEngine: engine, sttModel: model });
  }

  private async status(sessionId: string): Promise<TranscriptionStatus> {
    const job = this.job;
    if (job?.sessionId === sessionId) return running(job);
    const record = await this.deps.store.get(sessionId);
    if (!record) throw new NotetakerError("SESSION_NOT_FOUND");
    const { session } = record;
    const log = await readLog(this.logPath(sessionId));
    const languages = log?.header.languages ?? (session.languages.length > 0 ? session.languages : SUGGESTED);
    const base = { sessionId, progress: 0, languages, model: this.deps.locate(languages)?.model ?? null };
    if (session.sttEngine !== NO_STT_ENGINE) return { ...base, state: "done", progress: 1, model: session.sttModel ?? null };
    const parts = await this.parts(sessionId);
    if (parts.length === 0) return { ...base, state: "none" };
    const lastError = this.errors.get(sessionId);
    const done = (log?.clips ?? []).reduce((n, c) => n + c.endMs - c.startMs, 0);
    const total = parts.reduce((n, p) => n + (p.durationMs ?? 0), 0);
    return {
      ...base,
      state: done > 0 ? "partial" : "ready",
      progress: total > 0 ? Math.min(1, done / total) : 0,
      ...(lastError !== undefined && { lastError }),
    };
  }

  private publishProgress(job: Job): void {
    this.deps.publish(running(job));
  }

  private logPath(sessionId: string): string {
    return join(this.deps.root, sessionId, LOG);
  }
}

function running(job: Job): TranscriptionStatus {
  return { sessionId: job.sessionId, state: "running", progress: job.progress, model: job.model, languages: job.languages };
}

const toSamples = (ms: number) => Math.round((ms * BATCH_SAMPLE_RATE) / 1000);

function failure(e: NotetakerError): TranscriptionResult {
  return { ok: false, code: e.code, message: e.message };
}

function describe(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  return e.cause instanceof Error ? `${e.message} (${e.cause.message})` : e.message;
}
