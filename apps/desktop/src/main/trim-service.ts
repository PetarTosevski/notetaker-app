import { minuteLevels, NO_STT_ENGINE, NotetakerError, suggestTrim, type SessionStore } from "@notetaker/core";
import type { RecordingCommand } from "@notetaker/protocol";
import type { TrimResult } from "../shared/bridge.js";
import { completeParts, recordingSource } from "./recording-source.js";
import type { RecordingStore } from "./recording-store.js";

export interface TrimServiceDeps {
  recordings: Pick<RecordingStore, "get" | "path" | "setTrim">;
  store: Pick<SessionStore, "get">;
  decode(webm: Buffer): Promise<Int16Array>;
  /** The session is being recorded, or a job may be reading it. */
  isBusy(sessionId: string): boolean;
}

/** Chooses the stretch of a recording that gets processed. */
export class TrimService {
  constructor(private readonly deps: TrimServiceDeps) {}

  async handle(command: Extract<RecordingCommand, { type: "recording.trim" | "recording.suggestTrim" }>): Promise<TrimResult> {
    try {
      const { sessionId } = command;
      if (this.deps.isBusy(sessionId)) throw new NotetakerError("TRANSCRIPTION_BUSY");
      const session = (await this.deps.store.get(sessionId))?.session;
      if (!session) throw new NotetakerError("SESSION_NOT_FOUND");
      if (command.type === "recording.trim") {
        // The transcript is append-only: it can't lose lines afterwards.
        if (session.sttEngine !== NO_STT_ENGINE) throw new NotetakerError("TRANSCRIPTION_EXISTS");
        await this.deps.recordings.setTrim(sessionId, command.trim ?? undefined);
        return { ok: true };
      }
      const parts = completeParts(await this.deps.recordings.get(sessionId));
      if (parts.length === 0) throw new NotetakerError("RECORDING_NOT_FOUND");
      const source = recordingSource(session, parts, (p) => this.deps.recordings.path(sessionId, p), (webm) => this.deps.decode(webm));
      return { ok: true, suggestion: suggestTrim((await minuteLevels(source)).sort((a, b) => a.startMs - b.startMs)) };
    } catch (e) {
      if (e instanceof NotetakerError) return { ok: false, code: e.code, message: e.message };
      throw e;
    }
  }
}
