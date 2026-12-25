import { readFile } from "node:fs/promises";
import { minuteLevels, NO_STT_ENGINE, NotetakerError, trimOptions, type MinuteLevel, type SessionStore } from "@notetaker/core";
import type { RecordingCommand, Trim, TrimOption } from "@notetaker/protocol";
import type { TrimResult } from "../shared/bridge.js";
import { completeParts } from "./recording-source.js";
import type { RecordingStore } from "./recording-store.js";
import { sliceWebm } from "./webm.js";

const SAMPLE_EVERY_MS = 30_000;

export interface TrimServiceDeps {
  recordings: Pick<RecordingStore, "get" | "path" | "trim" | "setTrim" | "trimOptions" | "setTrimOptions">;
  store: Pick<SessionStore, "get">;
  decode(webm: Buffer): Promise<Int16Array>;
  /** The session is being recorded, or a job may be reading it. */
  isBusy(sessionId: string): boolean;
}

/** Decides which stretch of a recording gets processed: by listening for
 *  where people talk, unless the user chose. */
export class TrimService {
  /** Whoever asks while it is listening shares the answer. */
  private readonly listening = new Map<string, Promise<void>>();

  constructor(private readonly deps: TrimServiceDeps) {}

  /** The stretch to process, found and stored now if nobody decided yet. */
  async decide(sessionId: string): Promise<Trim | null> {
    if ((await this.deps.recordings.trim(sessionId)) === undefined) await this.listen(sessionId);
    return (await this.deps.recordings.trim(sessionId)) ?? null;
  }

  private async options(sessionId: string): Promise<TrimOption[]> {
    if (!(await this.deps.recordings.trimOptions(sessionId))) await this.listen(sessionId);
    return (await this.deps.recordings.trimOptions(sessionId)) ?? [];
  }

  private listen(sessionId: string): Promise<void> {
    let work = this.listening.get(sessionId);
    if (!work) {
      work = this.measure(sessionId).finally(() => this.listening.delete(sessionId));
      this.listening.set(sessionId, work);
    }
    return work;
  }

  private async measure(sessionId: string): Promise<void> {
    const session = (await this.deps.store.get(sessionId))?.session;
    if (!session) throw new NotetakerError("SESSION_NOT_FOUND");
    const parts = completeParts(await this.deps.recordings.get(sessionId));
    if (parts.length === 0) throw new NotetakerError("RECORDING_NOT_FOUND");
    const start = session.startedAt ?? session.createdAt;
    const levels: MinuteLevel[] = [];
    // One channel is enough to know when people talk, and counts time once.
    for (const p of parts.filter((x) => x.channel === parts[0]!.channel)) {
      const part = { startMs: Math.max(0, p.startedAt - start), durationMs: p.durationMs ?? 0 };
      levels.push(...(await minuteLevels(part, this.samples(this.deps.recordings.path(sessionId, p)))));
    }
    await this.deps.recordings.setTrimOptions(sessionId, trimOptions(levels.sort((a, b) => a.startMs - b.startMs)));
  }

  /** A few seconds out of every half minute: decoding all of a long
   *  recording would take minutes. */
  private async *samples(path: string): AsyncGenerator<{ offsetMs: number; samples: Int16Array }> {
    let next = 0;
    for (const slice of sliceWebm(await readFile(path), 1)) {
      if (slice.startMs < next) continue;
      next = (Math.floor(slice.startMs / SAMPLE_EVERY_MS) + 1) * SAMPLE_EVERY_MS;
      yield { offsetMs: slice.startMs, samples: await this.deps.decode(slice.bytes) };
    }
  }

  async handle(command: Extract<RecordingCommand, { type: "recording.trim" | "recording.trimOptions" }>): Promise<TrimResult> {
    try {
      const { sessionId } = command;
      if (this.deps.isBusy(sessionId)) throw new NotetakerError("TRANSCRIPTION_BUSY");
      const session = (await this.deps.store.get(sessionId))?.session;
      if (!session) throw new NotetakerError("SESSION_NOT_FOUND");
      if (command.type === "recording.trim") {
        // The transcript is append-only: it can't lose lines afterwards.
        if (session.sttEngine !== NO_STT_ENGINE) throw new NotetakerError("TRANSCRIPTION_EXISTS");
        await this.deps.recordings.setTrim(sessionId, command.trim);
      }
      if (session.sttEngine !== NO_STT_ENGINE) throw new NotetakerError("TRANSCRIPTION_EXISTS");
      const options = await this.options(sessionId);
      return { ok: true, trim: await this.decide(sessionId), options };
    } catch (e) {
      if (e instanceof NotetakerError) return { ok: false, code: e.code, message: e.message };
      throw e;
    }
  }
}
