import { join } from "node:path";
import {
  errorCode,
  NO_STT_ENGINE,
  NotetakerError,
  transcribeRecording,
  type BatchTranscriber,
  type Clock,
  type RecordingSource,
  type SessionStore,
  type TranscriptLine,
} from "@notetaker/core";
import { TranscriptionCommand, type RecordingPart, type SessionRecord, type TranscriptionStatus, type Trim } from "@notetaker/protocol";
import type { TranscriptionResult } from "../shared/bridge.js";
import { completeParts, recordingSource } from "./recording-source.js";
import type { RecordingStore } from "./recording-store.js";
import { clipLog } from "./work-log.js";

/** Finished clips. Each transcript of a recording has a log of its own. */
const logName = (revision: number) => (revision === 1 ? "transcription.jsonl" : `transcription-${revision}.jsonl`);
const WAIT_MS = 5_000;
/** Audio to have gone through before the speed says anything. */
const ESTIMATE_AFTER_MS = 60_000;
const ESTIMATE_CLIPS = 20;
/** Times in a file and in its decoded audio can differ by a little. */
const CUT_SLACK_MS = 1_000;
/** Suggested when neither the session nor earlier work names a language. */
const SUGGESTED = ["mk"];

export interface TranscriptionServiceDeps {
  /** The sessions folder. */
  root: string;
  recordings: Pick<RecordingStore, "get" | "path" | "trim">;
  store: Pick<SessionStore, "get" | "appendSegment" | "putSession" | "replaceTranscript">;
  /** The session being recorded: it can't be transcribed yet, and while
   *  there is one the job waits, so it never competes with a recording. */
  activeSessionId(): string | undefined;
  /** Which stretch to transcribe; finds it when nobody chose. */
  decideTrim(sessionId: string): Promise<Trim | null>;
  /** Names and words for the speech model, shared by all sessions. */
  glossary: { load(): Promise<string[]>; save(terms: string[]): Promise<void> };
  clock: Clock;
  /** Another long job is using the computer, or this session's transcript. */
  isBusy(sessionId: string): boolean;
  /** A short WebM file to 16 kHz mono PCM. */
  decode(webm: Buffer): Promise<Int16Array>;
  /** The ways to transcribe; the first is used when nothing says otherwise. */
  engines: readonly TranscriptionEngine[];
  /** The way chosen last time, kept for the next recording. */
  preferred: { load(): Promise<string | undefined>; save(engine: string): Promise<void> };
  /** The model and languages a way would use; undefined when it can't be
   *  used now (nothing installed, no key). */
  locate(languages: readonly string[], engine: string): Found | undefined | Promise<Found | undefined>;
  open(languages: readonly string[], engine: string): Promise<{ transcriber: BatchTranscriber; close(): Promise<void> }>;
  delay(ms: number): Promise<void>;
  publish(status: TranscriptionStatus): void;
  warn(message: string): void;
}

interface Found {
  model: string;
  languages: readonly string[];
}

/** A way to transcribe that can be chosen. */
export interface TranscriptionEngine {
  id: string;
  title: string;
  /** The audio leaves this computer. */
  cloud: boolean;
  /** Clips in a log whose header names this BatchTranscriber id are its work. */
  made(transcriberId: string): boolean;
}

interface Job {
  sessionId: string;
  engine: string;
  /** The transcript it makes: 1, or higher for a session that has one. */
  revision: number;
  saved: boolean;
  phase: "trim" | "prepare" | "transcribe";
  progress: number;
  doneMs: number;
  totalMs: number;
  remainingMs: number | undefined;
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
          await this.start(command.sessionId, command.languages, command.glossary, command.again, command.engine);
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

  get isRunning(): boolean {
    return this.job !== undefined;
  }

  /** Its transcript is being made (again). */
  isRunningFor(sessionId: string): boolean {
    return this.job?.sessionId === sessionId;
  }

  /** Resolves when no job is running. */
  async idle(): Promise<void> {
    await this.job?.finished;
  }

  // ------------------------------------------------------------- internals

  private async start(sessionId: string, languages: string[], glossary: string[] | undefined, again: boolean, asked: string | undefined): Promise<void> {
    if (this.job || this.deps.isBusy(sessionId)) throw new NotetakerError("TRANSCRIPTION_BUSY");
    if (asked !== undefined && !this.deps.engines.some((e) => e.id === asked)) throw new NotetakerError("INPUT_INVALID");
    // Claimed before the first await, so two starts can't both run.
    const job: Job = { sessionId, engine: asked ?? "", revision: 1, saved: false, phase: "trim", progress: 0, doneMs: 0, totalMs: 0, remainingMs: undefined, model: "", languages, stopped: false, close: undefined, finished: Promise.resolve() };
    this.job = job;
    let work: { record: SessionRecord; parts: RecordingPart[] };
    try {
      work = await this.usable(sessionId, again);
      job.revision = nextRevision(work.record);
      job.engine = asked ?? (await this.engine(sessionId, job.revision));
      const found = await this.deps.locate(languages, job.engine);
      if (!found) throw new NotetakerError(this.deps.engines.find((e) => e.id === job.engine)?.cloud ? "STT_KEY_MISSING" : "STT_ENGINE_MISSING");
      job.model = found.model;
      job.languages = [...found.languages];
      if (asked !== undefined) await this.deps.preferred.save(asked);
      // Shown from the first moment: a bar at 0 looks like lost work.
      const before = await this.saved(sessionId, job.revision);
      if (before) Object.assign(job, before);
      if (glossary) await this.deps.glossary.save(glossary);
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
        const status = await this.status(sessionId);
        // Stopped before its first clip: the old transcript is no result.
        this.deps.publish(status.state === "done" && !job.saved ? { ...status, state: "partial", again: true, progress: 0 } : status);
      });
  }

  private async usable(sessionId: string, again: boolean): Promise<{ record: SessionRecord; parts: RecordingPart[] }> {
    const record = await this.deps.store.get(sessionId);
    if (!record) throw new NotetakerError("SESSION_NOT_FOUND");
    if (record.session.sttEngine !== NO_STT_ENGINE && !again) throw new NotetakerError("TRANSCRIPTION_EXISTS");
    const parts = await this.parts(sessionId);
    if (parts.length === 0) throw new NotetakerError("RECORDING_NOT_FOUND");
    return { record, parts };
  }

  /** The way used when none is named: the one that made the clips there
   *  are, else the one chosen last, else the first. */
  private async engine(sessionId: string, revision: number): Promise<string> {
    const { engines } = this.deps;
    const log = await clipLog.read(this.logPath(sessionId, revision));
    const started = log?.items.length ? engines.find((e) => e.made(log.header.engine)) : undefined;
    const preferred = started ? undefined : await this.deps.preferred.load();
    return (started ?? engines.find((e) => e.id === preferred) ?? engines[0]!).id;
  }

  /** How far earlier runs got; undefined when there is nothing yet. */
  private async saved(sessionId: string, revision: number): Promise<{ progress: number; doneMs: number; totalMs: number } | undefined> {
    const session = (await this.deps.store.get(sessionId))?.session;
    const log = await clipLog.read(this.logPath(sessionId, revision));
    if (!session || !log) return undefined;
    const trim = (await this.deps.recordings.trim(sessionId)) ?? undefined;
    const parts = recordingSource(session, await this.parts(sessionId), () => "", (webm) => this.deps.decode(webm), trim).parts;
    const totalMs = parts.reduce((n, p) => n + p.durationMs, 0);
    const doneMs = Math.min(totalMs, log.items.reduce((n, c) => n + c.endMs - c.startMs, 0));
    return totalMs > 0 ? { progress: doneMs / totalMs, doneMs, totalMs } : undefined;
  }

  /** Complete parts; none while the session is still being recorded. */
  private async parts(sessionId: string): Promise<RecordingPart[]> {
    if (this.deps.activeSessionId() === sessionId) return [];
    return completeParts(await this.deps.recordings.get(sessionId));
  }

  private async run(job: Job, languages: string[], record: SessionRecord, parts: RecordingPart[]): Promise<void> {
    const { session } = record;
    this.publishProgress(job);
    const trim = (await this.deps.decideTrim(session.id)) ?? undefined;
    if (job.stopped) return;
    job.phase = "prepare";
    this.publishProgress(job);
    const engine = await this.deps.open(languages, job.engine).catch((cause: unknown) => {
      throw cause instanceof NotetakerError ? cause : new NotetakerError("STT_OPEN_FAILED", undefined, { cause });
    });
    job.close = () => engine.close();
    try {
      if (job.stopped) return;
      const glossary = await this.deps.glossary.load();
      const source = recordingSource(session, parts, (p) => this.deps.recordings.path(session.id, p), (webm) => this.deps.decode(webm), trim);
      const path = this.logPath(session.id, job.revision);
      await this.keepAcrossTrim(path, source, trim);
      const log = await clipLog.open(path, { schemaVersion: 1, engine: engine.transcriber.id, model: job.model, languages: job.languages, ...(trim && { trim }) });
      job.phase = "transcribe";
      this.publishProgress(job);
      /** The latest clips, to judge the speed by: it changes with whatever
       *  else the laptop is doing. */
      const timed: { at: number; doneMs: number }[] = [];
      const lines = await transcribeRecording({
        source,
        transcriber: engine.transcriber,
        log,
        languages: job.languages,
        glossary,
        beforeClip: async () => {
          while (!job.stopped && this.deps.activeSessionId() !== undefined) await this.deps.delay(WAIT_MS);
          if (job.stopped) throw new Error("stopped");
          if (timed.length === 0) timed.push({ at: this.deps.clock.now(), doneMs: job.doneMs });
        },
        onProgress: (done, total) => {
          // Reading back over finished clips is no step backwards.
          job.doneMs = Math.max(job.doneMs, done);
          job.progress = total === 0 ? 1 : Math.min(1, job.doneMs / total);
          job.totalMs = total;
          const [first] = timed;
          if (first) {
            const now = this.deps.clock.now();
            timed.push({ at: now, doneMs: done });
            if (timed.length > ESTIMATE_CLIPS) timed.shift();
            if (done - first.doneMs >= ESTIMATE_AFTER_MS) job.remainingMs = Math.round(((now - first.at) / (done - first.doneMs)) * (total - done));
          }
          this.publishProgress(job);
        },
      });
      await this.save(job.revision, record, parts, lines, engine.transcriber.id, job.model, trim);
      job.saved = true;
    } finally {
      await engine.close();
    }
  }

  /** Another end for the same start: the clips up to there are still right,
   *  and can be hours of work. Only clips cut short by the old end, or
   *  reaching past the new one, are done again. */
  private async keepAcrossTrim(path: string, source: RecordingSource, trim: Trim | undefined): Promise<void> {
    const log = await clipLog.read(path);
    if (!log || JSON.stringify(log.header.trim) === JSON.stringify(trim)) return;
    if ((log.header.trim?.startMs ?? 0) !== (trim?.startMs ?? 0)) return;
    const end = Math.min(log.header.trim?.endMs ?? Infinity, trim?.endMs ?? Infinity);
    const startOf = new Map(source.parts.map((p) => [p.id, p.startMs]));
    const kept = log.items.filter((c) => (startOf.get(c.partId) ?? Infinity) + c.endMs < end - CUT_SLACK_MS);
    await clipLog.replace(path, { ...log.header, trim }, kept);
  }

  /** Writes the transcript. Ids and order come from the finished work log,
   *  so after a crash in here the next run adds only what is missing. */
  private async save(revision: number, { session, segments }: SessionRecord, parts: RecordingPart[], lines: TranscriptLine[], engine: string, model: string, trim: Trim | undefined): Promise<void> {
    // Other ids each time: what cites a line of one transcript must never
    // point at a line of another.
    const prefix = revision === 1 ? session.id : `${session.id}_t${revision}`;
    const made = lines.map(({ language, ...line }, seq) => ({ id: `${prefix}_seg_${seq}`, sessionId: session.id, seq, ...line, ...(language !== undefined && { language }) }));
    const last = parts.at(-1)!;
    // An interrupted session is complete now: its recording is all there is.
    // A trimmed one ended where it was cut, not when somebody pressed Stop.
    const start = session.startedAt ?? session.createdAt;
    const recorded = session.endedAt ?? last.startedAt + (last.durationMs ?? 0);
    const endedAt = trim ? Math.min(recorded, start + trim.endMs) : recorded;
    const done = { ...session, status: "done" as const, endedAt, sttEngine: engine, sttModel: model };
    if (revision > 1) return this.deps.store.replaceTranscript(done, made);
    for (const segment of made.slice(segments.length)) await this.deps.store.appendSegment(segment);
    await this.deps.store.putSession(done);
  }

  private async status(sessionId: string): Promise<TranscriptionStatus> {
    const job = this.job;
    if (job?.sessionId === sessionId) return running(job);
    const record = await this.deps.store.get(sessionId);
    if (!record) throw new NotetakerError("SESSION_NOT_FOUND");
    const { session } = record;
    const revision = nextRevision(record);
    const log = await clipLog.read(this.logPath(sessionId, revision));
    const languages = log?.header.languages ?? (session.languages.length > 0 ? session.languages : SUGGESTED);
    const engine = await this.engine(sessionId, revision);
    const engines = await Promise.all(this.deps.engines.map(async ({ id, title, cloud }) => ({ id, title, cloud, model: (await this.deps.locate(languages, id))?.model ?? null })));
    const base = { sessionId, progress: 0, languages, model: engines.find((e) => e.id === engine)?.model ?? null, engine, engines, glossary: await this.deps.glossary.load() };
    const lastError = this.errors.get(sessionId);
    const parts = await this.parts(sessionId);
    if (revision > 1 && (!log?.items.length || parts.length === 0)) {
      return { ...base, state: "done", progress: 1, model: session.sttModel ?? null, ...(lastError !== undefined && { lastError }) };
    }
    if (parts.length === 0) return { ...base, state: "none" };
    const done = (log?.items ?? []).reduce((n, c) => n + c.endMs - c.startMs, 0);
    const trim = (await this.deps.recordings.trim(sessionId)) ?? undefined;
    const total = recordingSource(session, parts, () => "", (webm) => this.deps.decode(webm), trim).parts.reduce((n, p) => n + p.durationMs, 0);
    return {
      ...base,
      state: done > 0 ? "partial" : "ready",
      ...(revision > 1 && { again: true as const }),
      progress: total > 0 ? Math.min(1, done / total) : 0,
      ...(lastError !== undefined && { lastError }),
    };
  }

  private publishProgress(job: Job): void {
    this.deps.publish(running(job));
  }

  private logPath(sessionId: string, revision: number): string {
    return join(this.deps.root, sessionId, logName(revision));
  }
}

/** The transcript a job would make now. Counting on from the stored one
 *  also keeps a log that was already used from being taken for a new one. */
function nextRevision({ session, revision = 1 }: SessionRecord): number {
  return session.sttEngine === NO_STT_ENGINE ? 1 : revision + 1;
}

function running(job: Job): TranscriptionStatus {
  return { sessionId: job.sessionId, state: "running", ...(job.revision > 1 && { again: true as const }), phase: job.phase, progress: job.progress, ...(job.engine !== "" && { engine: job.engine }), ...(job.totalMs > 0 && { doneMs: job.doneMs, totalMs: job.totalMs }), ...(job.remainingMs !== undefined && { remainingMs: job.remainingMs }), model: job.model, languages: job.languages };
}

function failure(e: NotetakerError): TranscriptionResult {
  return { ok: false, code: e.code, message: e.message };
}

function describe(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  return e.cause instanceof Error ? `${e.message} (${e.cause.message})` : e.message;
}
