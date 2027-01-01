import { join } from "node:path";
import { sessionDir, type SessionsRoot } from "./sessions-folder.js";
import { analyzeVoices, carryNames, errorCode, linkSpeakers, linkVoices, matchVoices, NotetakerError, speakerLabels, speakerNames, type BlockVoice, spokenLines, usableSuggestions, type SpeakerNamer, type Clock, type DoneBlock, type RecordedPart, type RecordingSource, type SessionStore, type VoiceAnalyzer } from "@notetaker/core";
import { SpeakersCommand, type RecordingPart, type NameSuggestion, type SessionRecord, type SpeakersStatus, type Trim, type VoiceMatch } from "@notetaker/protocol";
import type { SpeakersResult } from "../shared/bridge.js";
import { completeParts, recordingSource } from "./recording-source.js";
import type { VoiceBook } from "./voice-book.js";
import type { RecordingStore } from "./recording-store.js";
import { voiceLog } from "./work-log.js";

const LOG = "voices.jsonl";
const WAIT_MS = 5_000;
/** Blocks reaching this close to a part's end cover it: the decoded audio
 *  can be a little shorter than the file says. */
const END_SLACK_MS = 1_000;

export interface SpeakerServiceDeps {
  root: SessionsRoot;
  recordings: Pick<RecordingStore, "get" | "path" | "trim">;
  store: Pick<SessionStore, "get" | "putSpeakers">;
  clock: Clock;
  activeSessionId(): string | undefined;
  /** Another long job is using the computer. */
  isBusy(): boolean;
  decode(webm: Buffer): Promise<Int16Array>;
  /** Downloads the voice models when they are missing. */
  prepare(onProgress: (fraction: number) => void, signal: AbortSignal): Promise<void>;
  open(): Promise<{ analyzer: VoiceAnalyzer; close(): void }>;
  voiceBook: VoiceBook;
  /** Suggests names; undefined without a Claude API key. */
  makeNamer(): Promise<SpeakerNamer | undefined>;
  delay(ms: number): Promise<void>;
  publish(status: SpeakersStatus): void;
  warn(message: string): void;
}

interface Job {
  sessionId: string;
  phase: "download" | "analyze";
  progress: number;
  abort: AbortController;
  finished: Promise<void>;
}

/** Works out who spoke when in a transcribed recording, one session at a
 *  time. Voices found so far are kept, so a stopped job continues, and
 *  another number of people only regroups them. */
export class SpeakerService {
  private job: Job | undefined;
  private readonly errors = new Map<string, string>();

  constructor(private readonly deps: SpeakerServiceDeps) {}

  get isRunning(): boolean {
    return this.job !== undefined;
  }

  async handle(raw: unknown): Promise<SpeakersResult> {
    const parsed = SpeakersCommand.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    const command = parsed.data;
    try {
      if (command.type === "speakers.start") await this.start(command.sessionId, command.expected);
      if (command.type === "speakers.stop" && this.job?.sessionId === command.sessionId) await this.shutdown();
      if (command.type === "speakers.rename") await this.rename(command.sessionId, command.speaker, command.name);
      if (command.type === "speakers.remember") await this.remember(command.sessionId);
      const matches = command.type === "speakers.recognize" ? await this.recognize(command.sessionId) : undefined;
      const suggestions = command.type === "speakers.suggest" ? await this.suggest(command.sessionId, command.expectedNames) : undefined;
      return { ok: true, status: await this.status(command.sessionId), ...(suggestions && { suggestions }), ...(matches && { matches }) };
    } catch (e) {
      if (e instanceof NotetakerError) return failure(e);
      throw e;
    }
  }

  async shutdown(): Promise<void> {
    this.job?.abort.abort();
    await this.job?.finished;
  }

  async idle(): Promise<void> {
    await this.job?.finished;
  }

  // ------------------------------------------------------------- internals

  private async rename(sessionId: string, speaker: number, name: string): Promise<void> {
    if (this.job?.sessionId === sessionId) throw new NotetakerError("TRANSCRIPTION_BUSY");
    const { speakers } = await this.named(sessionId);
    if (!speakers.turns.some((t) => t.speaker === speaker)) throw new NotetakerError("SPEAKERS_MISSING");
    await this.deps.store.putSpeakers({ ...speakers, renames: [...speakers.renames, { speaker, name, at: this.deps.clock.now() }] });
  }

  private async suggest(sessionId: string, expectedNames: string[]): Promise<NameSuggestion[]> {
    const { record, speakers } = await this.named(sessionId);
    const namer = await this.deps.makeNamer();
    if (!namer) throw new NotetakerError("SUMMARY_UNAVAILABLE");
    const numbers = [...new Set(speakers.turns.map((t) => t.speaker))].sort((a, b) => a - b);
    // By number: names given so far must not steer the answer.
    const lines = spokenLines(record.segments, speakerLabels(record.segments, { ...speakers, renames: [] }));
    return usableSuggestions(await namer.suggest({ lines, speakers: numbers, expectedNames }), numbers, lines);
  }

  /** Voices of the session's speakers, by number. They come from the voice
   *  log, grouped the same way as the stored turns. */
  private async voices(sessionId: string, expected: number | undefined): Promise<{ analyzer: string; voices: Map<number, BlockVoice> }> {
    const log = await voiceLog.read(this.logPath(sessionId));
    if (!log) throw new NotetakerError("SPEAKERS_MISSING");
    const parts = completeParts(await this.deps.recordings.get(sessionId));
    const inPlay = parts.length > 0 ? inOrder(log.items, parts) : log.items;
    return { analyzer: log.header.analyzer, voices: linkSpeakers(inPlay, expected).voices };
  }

  private async recognize(sessionId: string): Promise<VoiceMatch[]> {
    const { speakers } = await this.named(sessionId);
    const { analyzer, voices } = await this.voices(sessionId, speakers.expected);
    const people = (await this.deps.voiceBook.people()).filter((p) => p.analyzer === analyzer);
    return matchVoices(voices, people);
  }

  private async remember(sessionId: string): Promise<void> {
    const { speakers } = await this.named(sessionId);
    const { analyzer, voices } = await this.voices(sessionId, speakers.expected);
    for (const [speaker, name] of speakerNames(speakers)) {
      const voice = voices.get(speaker);
      if (voice) await this.deps.voiceBook.remember({ name, voice, analyzer, sessionId });
    }
  }

  private async named(sessionId: string) {
    const record = await this.deps.store.get(sessionId);
    if (!record) throw new NotetakerError("SESSION_NOT_FOUND");
    if (!record.speakers) throw new NotetakerError("SPEAKERS_MISSING");
    return { record, speakers: record.speakers };
  }

  private async start(sessionId: string, expected: number | undefined): Promise<void> {
    if (this.job || this.deps.isBusy()) throw new NotetakerError("TRANSCRIPTION_BUSY");
    const job: Job = { sessionId, phase: "analyze", progress: 0, abort: new AbortController(), finished: Promise.resolve() };
    this.job = job;
    let record: SessionRecord | undefined;
    let parts: RecordingPart[];
    try {
      record = await this.deps.store.get(sessionId);
      if (!record) throw new NotetakerError("SESSION_NOT_FOUND");
      parts = await this.parts(sessionId);
      if (parts.length === 0) throw new NotetakerError("RECORDING_NOT_FOUND");
      if (record.segments.length === 0) throw new NotetakerError("TRANSCRIPT_MISSING");
    } catch (e) {
      this.job = undefined;
      throw e;
    }
    this.errors.delete(sessionId);
    job.finished = this.run(job, record, parts, expected)
      .catch((e: unknown) => {
        if (job.abort.signal.aborted) return;
        this.errors.set(sessionId, errorCode(e) ?? "SPEAKERS_FAILED");
        const cause = e instanceof Error && e.cause instanceof Error ? ` (${e.cause.message})` : "";
        this.deps.warn(`speakers: ${e instanceof Error ? e.message : String(e)}${cause}`);
      })
      .then(async () => {
        this.job = undefined;
        this.deps.publish(await this.status(sessionId));
      });
  }

  private async run(job: Job, { session, speakers: before }: SessionRecord, parts: RecordingPart[], expected: number | undefined): Promise<void> {
    const trim = (await this.deps.recordings.trim(session.id)) ?? undefined;
    const source = recordingSource(session, parts, (p) => this.deps.recordings.path(session.id, p), (webm) => this.deps.decode(webm), trim);
    const found = await voiceLog.read(this.logPath(session.id));
    const same = found && JSON.stringify(found.header.trim) === JSON.stringify(trim);
    const blocks = same && covers(found.items, source.parts) ? inOrder(found.items, source.parts) : await this.analyze(job, session.id, source, trim);
    const turns = linkVoices(blocks, expected);
    const at = this.deps.clock.now();
    await this.deps.store.putSpeakers({
      sessionId: session.id,
      ...(expected !== undefined && { expected }),
      turns,
      renames: before ? carryNames(before, turns, at) : [],
      createdAt: at,
    });
  }

  private async analyze(job: Job, sessionId: string, source: RecordingSource, trim: Trim | undefined): Promise<DoneBlock[]> {
    const { signal } = job.abort;
    const show = (phase: Job["phase"], progress: number) => {
      job.phase = phase;
      job.progress = Math.min(1, progress);
      this.deps.publish(running(job));
    };
    await this.deps.prepare((fraction) => show("download", fraction), signal);
    show("analyze", 0);
    const engine = await this.deps.open();
    // Ends the block it is working on, which can take minutes.
    signal.addEventListener("abort", () => engine.close());
    try {
      signal.throwIfAborted();
      return await analyzeVoices({
        source,
        analyzer: engine.analyzer,
        log: await voiceLog.open(this.logPath(sessionId), { schemaVersion: 1, analyzer: engine.analyzer.id, ...(trim && { trim }) }),
        beforeBlock: async () => {
          while (!signal.aborted && this.deps.activeSessionId() !== undefined) await this.deps.delay(WAIT_MS);
          signal.throwIfAborted();
        },
        onProgress: (done, total) => show("analyze", total === 0 ? 1 : done / total),
      });
    } finally {
      engine.close();
    }
  }

  private async parts(sessionId: string): Promise<RecordingPart[]> {
    if (this.deps.activeSessionId() === sessionId) return [];
    return completeParts(await this.deps.recordings.get(sessionId));
  }

  private async status(sessionId: string): Promise<SpeakersStatus> {
    if (this.job?.sessionId === sessionId) return running(this.job);
    const record = await this.deps.store.get(sessionId);
    if (!record) throw new NotetakerError("SESSION_NOT_FOUND");
    const lastError = this.errors.get(sessionId);
    const problem = lastError !== undefined ? { lastError } : {};
    // Also without the audio: the speakers can still be named.
    if (record.speakers) return { sessionId, state: "done", progress: 1, ...problem };
    const parts = await this.parts(sessionId);
    if (parts.length === 0 || record.segments.length === 0) return { sessionId, state: "none", progress: 0 };
    const items = (await voiceLog.read(this.logPath(sessionId)))?.items ?? [];
    const done = items.reduce((n, b) => n + b.endMs - b.startMs, 0);
    const source = recordingSource(record.session, parts, () => "", (webm) => this.deps.decode(webm), (await this.deps.recordings.trim(sessionId)) ?? undefined);
    const total = source.parts.reduce((n, p) => n + p.durationMs, 0);
    return { sessionId, state: done > 0 ? "partial" : "ready", progress: total > 0 ? Math.min(1, done / total) : 0, ...problem };
  }

  private logPath(sessionId: string): string {
    return join(sessionDir(this.deps.root, sessionId), LOG);
  }
}

function covers(blocks: readonly DoneBlock[], parts: readonly RecordedPart[]): boolean {
  return parts.every((p) => {
    const covered = blocks.filter((b) => b.partId === p.id).reduce((n, b) => n + b.endMs - b.startMs, 0);
    return covered >= p.durationMs - END_SLACK_MS;
  });
}

function inOrder(blocks: readonly DoneBlock[], parts: readonly Pick<RecordedPart, "id">[]): DoneBlock[] {
  return parts.flatMap((p) => blocks.filter((b) => b.partId === p.id));
}

function running(job: Job): SpeakersStatus {
  return { sessionId: job.sessionId, state: "running", phase: job.phase, progress: job.progress };
}

function failure(e: NotetakerError): SpeakersResult {
  return { ok: false, code: e.code, message: e.message };
}
