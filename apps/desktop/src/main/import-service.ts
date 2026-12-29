import { NO_STT_ENGINE, NotetakerError, type Clock, type IdGenerator, type SessionStore } from "@notetaker/core";
import { ImportCommand, RecordingChunk, type Session } from "@notetaker/protocol";
import type { CommandResult, RecordingResult } from "../shared/bridge.js";
import type { RecordingStore } from "./recording-store.js";

export interface ImportServiceDeps {
  recordings: Pick<RecordingStore, "write" | "get">;
  store: Pick<SessionStore, "putSession">;
  clock: Clock;
  ids: IdGenerator;
  hasProfile(id: string): boolean;
}

/** Makes a session of an existing file. It ends up exactly like one that
 *  was recorded here, so everything after that is the same. */
export class ImportService {
  private session: Session | undefined;

  constructor(private readonly deps: ImportServiceDeps) {}

  /** The session is being filled from a file right now. */
  isImporting(sessionId: string): boolean {
    return this.session?.id === sessionId;
  }

  async handle(raw: unknown): Promise<CommandResult> {
    const parsed = ImportCommand.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    const command = parsed.data;
    switch (command.type) {
      case "import.start": {
        if (this.session) return failure(new NotetakerError("IMPORT_BUSY"));
        if (!this.deps.hasProfile(command.profile)) return failure(new NotetakerError("SUMMARY_PROFILE_UNKNOWN"));
        const session: Session = {
          id: this.deps.ids.next("ses"),
          title: command.title,
          profile: command.profile,
          // Until it is finished it counts as interrupted, like a recording.
          status: "recording",
          channels: ["mic"],
          sttEngine: NO_STT_ENGINE,
          languages: command.languages,
          createdAt: this.deps.clock.now(),
          startedAt: command.recordedAt,
        };
        this.session = session;
        try {
          await this.deps.store.putSession(session);
        } catch (e) {
          this.session = undefined;
          throw e;
        }
        return { ok: true, session };
      }
      case "import.finish": {
        const session = this.session;
        if (session?.id !== command.sessionId) return failure(new NotetakerError("SESSION_NOT_FOUND"));
        this.session = undefined;
        const part = (await this.deps.recordings.get(session.id))?.[0];
        const complete = command.complete && part?.status === "ready";
        const ended: Session = { ...session, status: complete ? "done" : "failed", endedAt: session.startedAt! + (part?.durationMs ?? 0) };
        await this.deps.store.putSession(ended);
        return command.complete && !complete ? failure(new NotetakerError("IMPORT_FAILED")) : { ok: true, session: ended };
      }
    }
  }

  async chunk(raw: unknown): Promise<RecordingResult> {
    const parsed = RecordingChunk.safeParse(raw);
    if (!parsed.success) return failure(new NotetakerError("INPUT_INVALID"));
    if (this.session?.id !== parsed.data.sessionId) return failure(new NotetakerError("SESSION_NOT_FOUND"));
    try {
      await this.deps.recordings.write(parsed.data);
      return { ok: true };
    } catch (e) {
      if (e instanceof NotetakerError) return failure(e);
      throw e;
    }
  }
}

function failure(e: NotetakerError): { ok: false; code: NotetakerError["code"]; message: string } {
  return { ok: false, code: e.code, message: e.message };
}
