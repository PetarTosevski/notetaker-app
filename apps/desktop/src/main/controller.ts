import { AudioChunk, NotetakerCommand, NotetakerQuery, RecordingChunk, type NotetakerEvent, type RecordingPart, type Session, type SessionProgress, type SessionRecord } from "@notetaker/protocol";
import {
  canContinue,
  DEFAULT_SAMPLE_RATE,
  NotetakerError,
  RecordingSession,
  SessionNotes,
  SessionRecorder,
  type Clock,
  type IdGenerator,
  type IntegrationHost,
  type ProfileRegistry,
  type SessionStore,
  type SttEngine,
  type Summarizer,
} from "@notetaker/core";
import type { CommandResult, QueryResult, RecordingResult } from "../shared/bridge.js";
import type { AudioTap } from "./audio-tap.js";

/** Where compressed recordings go (RecordingStore). */
export interface RecordingSink {
  isOpen(partId: string): boolean;
  write(chunk: RecordingChunk): Promise<void>;
  whenDrained(ms: number): Promise<void>;
  close(): Promise<void>;
  /** The session's parts so far; undefined when it has no recording. */
  get(sessionId: string): Promise<RecordingPart[] | undefined>;
  /** Forgets where the recording was cut: it is about to get longer. */
  clearTrim(sessionId: string): Promise<void>;
}

/** How long quitting waits for the window to hand over its last audio. */
const LAST_AUDIO_MS = 3_000;

export interface ControllerDeps {
  recordings: RecordingSink;
  /** Builds the speech engine, starting whatever it needs (whisper-server).
   *  `engine` names one of several; without it, the one on this computer. */
  makeEngine(engine?: string): Promise<SttEngine>;
  clock: Clock;
  ids: IdGenerator;
  emit(event: NotetakerEvent): void;
  /** The notes backend, or undefined when notes are off (no API key). */
  makeSummarizer(): Promise<Summarizer | undefined>;
  profiles: ProfileRegistry;
  notesIntervalMs?: number;
  /** Where sessions are kept (transcript, notes, summary). */
  store: SessionStore;
  /** Pushes sessions to integrations through the outbox. */
  integrations?: IntegrationHost;
  /** The session is being imported, transcribed or otherwise worked on. */
  isProcessing?(sessionId: string): boolean;
  /** The step being worked on for a stored session right now, if any. */
  running?(sessionId: string): SessionProgress["running"];
  /** Gets a copy of the transcribed audio (development: NOTETAKER_SAVE_AUDIO). */
  audioTap?: AudioTap;
}

/**
 * The desktop app's session host: turns validated commands and audio from
 * the renderer into calls on one RecordingSession at a time.
 */
export class DesktopController {
  private session: RecordingSession | undefined;
  private notes: SessionNotes | undefined;
  private unsubscribe: (() => void) | undefined;
  private starting = false;
  private readonly recorder: SessionRecorder;

  constructor(private readonly deps: ControllerDeps) {
    this.recorder = new SessionRecorder({ store: deps.store, clock: deps.clock, emit: (e) => deps.emit(e) });
  }

  /** Read-only questions about stored sessions (rule 6: validated). */
  async query(raw: unknown): Promise<QueryResult> {
    const parsed = NotetakerQuery.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    const q = parsed.data;
    switch (q.type) {
      case "sessions.list": {
        const overview = await this.deps.store.overview(q.limit);
        return {
          ok: true,
          sessions: overview.map((o) => o.session),
          progress: overview.map(({ session, progress }) => {
            const running = this.deps.running?.(session.id);
            return running ? { ...progress, running } : progress;
          }),
        };
      }
      case "sessions.get": {
        // Let the session's queued writes land first, so the record is current.
        await this.recorder.flushed();
        const record = await this.deps.store.get(q.sessionId);
        return record ? { ok: true, record } : failure(new NotetakerError("SESSION_NOT_FOUND"));
      }
    }
  }

  async command(raw: unknown): Promise<CommandResult> {
    const parsed = NotetakerCommand.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    try {
      return { ok: true, session: await this.run(parsed.data) };
    } catch (e) {
      if (e instanceof NotetakerError) return failure(e);
      throw e;
    }
  }

  /** Feeds one audio chunk. Returns false when it was dropped: invalid,
   *  wrong rate, or no session listening (audio may trail a stop). */
  audio(raw: unknown): boolean {
    const session = this.session;
    if (!session || !isLive(session)) return false;
    const parsed = AudioChunk.safeParse(raw);
    if (!parsed.success || parsed.data.sampleRate !== DEFAULT_SAMPLE_RATE) return false;
    try {
      session.pushAudio(parsed.data);
      this.deps.audioTap?.push(session.id, parsed.data);
      return true;
    } catch (e) {
      if (e instanceof NotetakerError) return false;
      throw e;
    }
  }

  /** Stores one chunk of the session's recording. The last chunks of a part
   *  may arrive after the session ended; new parts may not. */
  async recordingChunk(raw: unknown): Promise<RecordingResult> {
    const parsed = RecordingChunk.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    const chunk = parsed.data;
    const session = this.session;
    if (!this.deps.recordings.isOpen(chunk.partId) && !(session?.id === chunk.sessionId && isLive(session))) {
      return failure(new NotetakerError("SESSION_NOT_RECORDING"));
    }
    try {
      await this.deps.recordings.write(chunk);
      return { ok: true };
    } catch (e) {
      if (e instanceof NotetakerError) return failure(e);
      throw e;
    }
  }

  /** The running session, for a window that has just loaded. After a crash
   *  or reload of the window this is how it picks the recording up again:
   *  the files the old window was writing are completed first. */
  async attach(): Promise<SessionRecord | undefined> {
    const session = this.session;
    if (!session || !isLive(session)) return undefined;
    await this.deps.recordings.close();
    await this.recorder.flushed();
    const stored = await this.deps.store.get(session.id);
    // It may have been stopped (local API) in the meantime.
    return isLive(session) ? { segments: [], ...stored, session: session.snapshot() } : undefined;
  }

  /** Id of the session being recorded (or paused) right now. */
  get activeSessionId(): string | undefined {
    return this.isRecording ? this.session?.id : undefined;
  }

  /** A session is being recorded (or paused) right now. */
  get isRecording(): boolean {
    return this.session !== undefined && isLive(this.session);
  }

  /** Called by the host's timer: rolling notes during silence, and
   *  integration deliveries (including retries and leftovers from the last
   *  run). */
  async tick(): Promise<void> {
    await Promise.all([this.notes?.tick(), this.deps.integrations?.pump()]);
  }

  /** Resolves when no notes or summary pass is running and every write
   *  has landed. */
  async settled(): Promise<void> {
    await this.notes?.idle();
    await this.recorder.flushed();
    await this.deps.integrations?.flushed();
  }

  /** Ends the running session (keeping its last sentence) before quitting.
   *  `windowOpen`: the window can still hand over the audio it holds. */
  async shutdown(windowOpen = false): Promise<void> {
    const session = this.session;
    if (session && isLive(session)) await session.stop();
    await this.recorder.flushed();
    await this.deps.integrations?.flushed();
    await this.deps.audioTap?.close();
    if (windowOpen) await this.deps.recordings.whenDrained(LAST_AUDIO_MS);
    await this.deps.recordings.close();
    this.unsubscribe?.();
  }

  // ------------------------------------------------------------- internals

  private async run(cmd: NotetakerCommand): Promise<Session> {
    switch (cmd.type) {
      case "session.start":
        return this.start(cmd);
      case "session.pause":
        this.find(cmd.sessionId).pause();
        this.recorder.snapshot(this.find(cmd.sessionId).snapshot());
        break;
      case "session.resume":
        this.find(cmd.sessionId).resume();
        this.recorder.snapshot(this.find(cmd.sessionId).snapshot());
        break;
      case "session.continue":
        return this.continue(cmd.sessionId);
      case "transcript.retry":
        this.find(cmd.sessionId).retryTranscript();
        break;
      case "session.stop":
        await this.find(cmd.sessionId).stop();
        break;
      case "summary.retry": {
        this.find(cmd.sessionId);
        if (!this.notes) throw new NotetakerError("SUMMARY_UNAVAILABLE");
        // The result arrives as a summary.ready or error event.
        void this.notes.retrySummary();
        break;
      }
    }
    return this.find(cmd.sessionId).snapshot();
  }

  private async start(cmd: Extract<NotetakerCommand, { type: "session.start" }>): Promise<Session> {
    if (this.starting || (this.session && (isLive(this.session) || this.session.currentStatus === "finalizing"))) {
      throw new NotetakerError("SESSION_ALREADY_ACTIVE");
    }
    const profile = this.deps.profiles.get(cmd.profile);
    const installed = new Set(this.deps.integrations?.list().map((i) => i.id) ?? []);
    if (cmd.shareWith.some((id) => !installed.has(id))) throw new NotetakerError("INTEGRATION_UNKNOWN");
    this.starting = true;
    try {
      const engine = cmd.liveTranscript
        ? await this.deps.makeEngine(cmd.liveEngine).catch((cause: unknown) => {
            if (cause instanceof NotetakerError) throw cause;
            throw new NotetakerError("STT_OPEN_FAILED", undefined, { cause });
          })
        : undefined;
      const session = new RecordingSession(
        {
          title: cmd.title,
          profile: cmd.profile,
          channels: cmd.channels,
          languages: cmd.languages,
          shareWith: cmd.shareWith,
          ...(cmd.workspaceId !== undefined && { workspaceId: cmd.workspaceId }),
        },
        { ...(engine && { engine }), clock: this.deps.clock, ids: this.deps.ids },
      );
      // Without a live transcript there is nothing to take notes from yet.
      const summarizer = cmd.liveTranscript ? await this.deps.makeSummarizer() : undefined;
      const notes =
        summarizer &&
        new SessionNotes(session.id, session.transcript, {
          summarizer,
          profile,
          clock: this.deps.clock,
          emit: (e) => {
            this.deps.emit(e);
            this.recorder.handle(e);
            this.deps.integrations?.handle(e);
          },
          ...(this.deps.notesIntervalMs !== undefined && { intervalMs: this.deps.notesIntervalMs }),
        });
      return await this.open(session, notes);
    } finally {
      this.starting = false;
    }
  }

  /** Goes on with a stored session that was interrupted: the same session,
   *  a new part of its recording. Record only, as there is no transcript to
   *  add to. */
  private async continue(sessionId: string): Promise<Session> {
    if (this.starting || (this.session && (isLive(this.session) || this.session.currentStatus === "finalizing"))) {
      throw new NotetakerError("SESSION_ALREADY_ACTIVE");
    }
    this.starting = true;
    try {
      const stored = (await this.deps.store.get(sessionId))?.session;
      if (!stored) throw new NotetakerError("SESSION_NOT_FOUND");
      const parts = (await this.deps.recordings.get(sessionId)) ?? [];
      if (this.deps.isProcessing?.(sessionId) || !canContinue(stored, parts, this.deps.clock.now())) throw new NotetakerError("SESSION_CANT_CONTINUE");
      await this.deps.recordings.clearTrim(sessionId);
      const session = new RecordingSession(
        {
          title: stored.title,
          profile: stored.profile,
          channels: stored.channels,
          languages: stored.languages,
          ...(stored.shareWith && { shareWith: stored.shareWith }),
          ...(stored.workspaceId !== undefined && { workspaceId: stored.workspaceId }),
          continues: stored,
        },
        { clock: this.deps.clock, ids: this.deps.ids },
      );
      return await this.open(session, undefined);
    } finally {
      this.starting = false;
    }
  }

  /** Makes the session the running one and starts it. */
  private async open(session: RecordingSession, notes: SessionNotes | undefined): Promise<Session> {
    this.unsubscribe?.();
    this.unsubscribe = session.subscribe((e) => {
      this.deps.emit(e);
      this.recorder.handle(e);
      this.deps.integrations?.handle(e);
      // A failed session's final status isn't in any event: store it.
      if (e.type === "error" && e.fatal) this.recorder.snapshot(session.snapshot());
      if (e.type === "session.ended" || (e.type === "error" && e.fatal)) void this.deps.audioTap?.close();
      notes?.handle(e);
    });
    this.session = session;
    this.notes = notes;
    await session.start();
    return session.snapshot();
  }

  private find(sessionId: string): RecordingSession {
    if (!this.session || this.session.id !== sessionId) throw new NotetakerError("SESSION_NOT_FOUND");
    return this.session;
  }
}

function isLive(session: RecordingSession): boolean {
  return session.currentStatus === "recording" || session.currentStatus === "paused";
}

function failure(e: NotetakerError): { ok: false; code: NotetakerError["code"]; message: string } {
  return { ok: false, code: e.code, message: e.message };
}
