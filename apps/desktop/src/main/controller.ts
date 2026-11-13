import { AudioChunk, NotetakerCommand, type NotetakerEvent, type Session } from "@notetaker/protocol";
import {
  DEFAULT_SAMPLE_RATE,
  NotetakerError,
  RecordingSession,
  type Clock,
  type IdGenerator,
  type SttEngine,
} from "@notetaker/core";
import type { CommandResult } from "../shared/bridge.js";

export interface ControllerDeps {
  /** Builds the speech engine, starting whatever it needs (whisper-server). */
  makeEngine(): Promise<SttEngine>;
  clock: Clock;
  ids: IdGenerator;
  emit(event: NotetakerEvent): void;
}

/**
 * The desktop app's session host: turns validated commands and audio from
 * the renderer into calls on one RecordingSession at a time.
 */
export class DesktopController {
  private session: RecordingSession | undefined;
  private unsubscribe: (() => void) | undefined;
  private starting = false;

  constructor(private readonly deps: ControllerDeps) {}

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
      return true;
    } catch (e) {
      if (e instanceof NotetakerError) return false;
      throw e;
    }
  }

  /** Ends the running session (keeping its last sentence) before quitting. */
  async shutdown(): Promise<void> {
    const session = this.session;
    if (session && isLive(session)) await session.stop();
    this.unsubscribe?.();
  }

  // ------------------------------------------------------------- internals

  private async run(cmd: NotetakerCommand): Promise<Session> {
    switch (cmd.type) {
      case "session.start":
        return this.start(cmd);
      case "session.pause":
        this.find(cmd.sessionId).pause();
        break;
      case "session.resume":
        this.find(cmd.sessionId).resume();
        break;
      case "session.stop":
        await this.find(cmd.sessionId).stop();
        break;
    }
    return this.find(cmd.sessionId).snapshot();
  }

  private async start(cmd: Extract<NotetakerCommand, { type: "session.start" }>): Promise<Session> {
    if (this.starting || (this.session && (isLive(this.session) || this.session.currentStatus === "finalizing"))) {
      throw new NotetakerError("SESSION_ALREADY_ACTIVE");
    }
    this.starting = true;
    try {
      const engine = await this.deps.makeEngine().catch((cause: unknown) => {
        if (cause instanceof NotetakerError) throw cause;
        throw new NotetakerError("STT_OPEN_FAILED", undefined, { cause });
      });
      const session = new RecordingSession(
        {
          title: cmd.title,
          profile: cmd.profile,
          channels: cmd.channels,
          languages: cmd.languages,
          ...(cmd.workspaceId !== undefined && { workspaceId: cmd.workspaceId }),
        },
        { engine, clock: this.deps.clock, ids: this.deps.ids },
      );
      this.unsubscribe?.();
      this.unsubscribe = session.subscribe((e) => this.deps.emit(e));
      this.session = session;
      await session.start();
      return session.snapshot();
    } finally {
      this.starting = false;
    }
  }

  private find(sessionId: string): RecordingSession {
    if (!this.session || this.session.id !== sessionId) throw new NotetakerError("SESSION_NOT_FOUND");
    return this.session;
  }
}

function isLive(session: RecordingSession): boolean {
  return session.currentStatus === "recording" || session.currentStatus === "paused";
}

function failure(e: NotetakerError): CommandResult {
  return { ok: false, code: e.code, message: e.message };
}
