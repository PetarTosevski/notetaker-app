import type {
  Channel,
  NotetakerEvent,
  Session,
  SessionStatus,
} from "@notetaker/protocol";
import { NotetakerError, errorCode } from "./errors.js";
import type { Clock, IdGenerator } from "./ports.js";
import type { AudioFrame, SttEngine, SttGap, SttResult, SttStream } from "./stt.js";
import { TranscriptStore } from "./transcript-store.js";

export interface SessionOptions {
  title: string;
  profile: string;
  channels: Channel[];
  workspaceId?: string;
  sampleRate?: number;
  /** [] = auto-detect, [x] = force x, several = auto-detect among them. */
  languages?: string[];
  /** Integrations that receive the session; none = private. */
  shareWith?: string[];
  /** The stored session this one goes on with after an interruption: same
   *  id and start, so the new audio lands on the same timeline. */
  continues?: Pick<Session, "id" | "createdAt" | "startedAt">;
}

export interface SessionDeps {
  /** Omitted = record only: nothing is transcribed while the session runs. */
  engine?: SttEngine;
  clock: Clock;
  ids: IdGenerator;
}

export type EventListener = (event: NotetakerEvent) => void;

/** Allowed status changes. Anything else throws SESSION_BAD_TRANSITION. */
const TRANSITIONS: Record<SessionStatus, readonly SessionStatus[]> = {
  idle: ["recording", "failed"],
  recording: ["paused", "finalizing", "failed"],
  paused: ["recording", "finalizing", "failed"],
  finalizing: ["done", "failed"],
  done: [],
  failed: [],
};

/** `sttEngine` of a session that wasn't transcribed live. */
export const NO_STT_ENGINE = "none";

export const DEFAULT_SAMPLE_RATE = 16_000;

/** A recording that stopped longer ago than this was over (the same limit
 *  as the cut the app recommends); what comes later is a new session. */
export const CONTINUE_WITHIN_MS = 3 * 3_600_000;

/**
 * Whether an interrupted session's recording can go on: it never ended, was
 * not turned into text yet, and its last audio is recent.
 */
export function canContinue(
  session: Pick<Session, "status" | "sttEngine" | "createdAt" | "startedAt">,
  parts: readonly { startedAt: number; durationMs?: number | undefined }[],
  now: number,
): boolean {
  if (session.status === "done" || session.status === "failed" || session.sttEngine !== NO_STT_ENGINE) return false;
  const last = Math.max(session.startedAt ?? session.createdAt, ...parts.map((p) => p.startedAt + (p.durationMs ?? 0)));
  return now - last <= CONTINUE_WITHIN_MS;
}

/**
 * One recording session: owns the status machine, feeds audio to the speech
 * engine and turns its results into protocol events. It does not summarize,
 * store audio or talk to integrations; those subscribe to its events.
 */
export class RecordingSession {
  readonly id: string;
  readonly transcript = new TranscriptStore();
  private status: SessionStatus = "idle";
  private stream: SttStream | undefined;
  private readonly listeners = new Set<EventListener>();
  private readonly createdAt: number;
  private startedAt: number | undefined;
  private endedAt: number | undefined;

  constructor(
    private readonly options: SessionOptions,
    private readonly deps: SessionDeps,
  ) {
    const known = deps.engine?.languages;
    const unknown = known && (options.languages ?? []).filter((code) => !known.includes(code));
    if (unknown && unknown.length > 0) {
      throw new NotetakerError("STT_LANGUAGE_UNSUPPORTED", `Unknown language code: ${unknown.join(", ")}.`);
    }
    this.id = options.continues?.id ?? deps.ids.next("ses");
    this.createdAt = options.continues?.createdAt ?? deps.clock.now();
    this.startedAt = options.continues?.startedAt;
  }

  /** Subscribe to events; returns the unsubscribe function. */
  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshot(): Session {
    return {
      id: this.id,
      title: this.options.title,
      profile: this.options.profile,
      status: this.status,
      channels: [...this.options.channels],
      sttEngine: this.deps.engine?.id ?? NO_STT_ENGINE,
      ...(this.deps.engine?.model !== undefined && { sttModel: this.deps.engine.model }),
      languages: [...(this.options.languages ?? [])],
      createdAt: this.createdAt,
      ...(this.options.workspaceId !== undefined && { workspaceId: this.options.workspaceId }),
      ...(this.startedAt !== undefined && { startedAt: this.startedAt }),
      ...(this.endedAt !== undefined && { endedAt: this.endedAt }),
      ...(this.options.shareWith && this.options.shareWith.length > 0 && { shareWith: [...this.options.shareWith] }),
    };
  }

  async start(): Promise<void> {
    this.assertCanMove("recording");
    try {
      this.stream = await this.deps.engine?.open(
        {
          sampleRate: this.options.sampleRate ?? DEFAULT_SAMPLE_RATE,
          channels: this.options.channels,
          languages: this.options.languages ?? [],
        },
        {
          onResult: (r) => this.handleResult(r),
          onError: (e, fatal) => this.handleEngineError(e, fatal),
          onGap: (gap) => this.handleGap(gap),
        },
      );
    } catch (cause) {
      this.fail("STT_OPEN_FAILED", cause);
      throw new NotetakerError("STT_OPEN_FAILED", undefined, { cause });
    }
    this.startedAt ??= this.deps.clock.now();
    this.moveTo("recording");
    this.emit({ type: "session.started", session: this.snapshot() });
  }

  /** Audio while paused is dropped on purpose: paused means "don't listen". */
  pushAudio(frame: AudioFrame): void {
    if (this.status === "paused") return;
    if (this.status !== "recording") throw new NotetakerError("SESSION_NOT_RECORDING");
    if (!this.options.channels.includes(frame.channel)) {
      throw new NotetakerError("STT_BAD_CHANNEL");
    }
    this.stream?.push(frame);
  }

  pause(): void {
    this.moveTo("paused");
    this.emit({ type: "session.paused" });
  }

  resume(): void {
    this.assertCanMove("recording");
    if (this.status !== "paused") throw new NotetakerError("SESSION_BAD_TRANSITION");
    this.moveTo("recording");
    this.emit({ type: "session.resumed" });
  }

  /** Has the engine try its service again after it gave up. The recording
   *  is not the session's business and went on meanwhile. */
  retryTranscript(): void {
    if (this.status !== "recording" && this.status !== "paused") throw new NotetakerError("SESSION_NOT_RECORDING");
    if (!this.stream?.retry) throw new NotetakerError("STT_RETRY_UNSUPPORTED");
    this.stream.retry();
  }

  /** Flushes the engine so the last sentence is kept, then ends the session. */
  async stop(): Promise<void> {
    this.moveTo("finalizing");
    this.emit({ type: "session.finalizing" });
    const stream = this.stream;
    this.stream = undefined;
    try {
      await stream?.flush();
      await stream?.close();
    } catch (cause) {
      this.fail("STT_STREAM_FAILED", cause);
      return;
    }
    this.transcript.clearPartials();
    this.endedAt = this.deps.clock.now();
    this.moveTo("done");
    this.emit({ type: "session.ended", session: this.snapshot() });
  }

  get currentStatus(): SessionStatus {
    return this.status;
  }

  // ------------------------------------------------------------- internals

  private handleResult(r: SttResult): void {
    if (this.status !== "recording" && this.status !== "finalizing") return;
    const speaker = r.speaker !== undefined ? { speaker: r.speaker } : {};
    if (!r.isFinal) {
      const partial = { sessionId: this.id, channel: r.channel, text: r.text, startMs: r.startMs, ...speaker };
      this.transcript.setPartial(partial);
      this.emit({ type: "segment.partial", partial });
      return;
    }
    const text = r.text.trim();
    if (text === "") return;
    const segment = {
      id: this.deps.ids.next("seg"),
      sessionId: this.id,
      seq: this.transcript.nextSeq,
      channel: r.channel,
      text,
      startMs: Math.max(0, Math.round(r.startMs)),
      endMs: Math.max(0, Math.round(r.endMs)),
      ...speaker,
      ...(r.language !== undefined && { language: r.language }),
      ...(r.confidence !== undefined && { confidence: r.confidence }),
    };
    this.transcript.appendFinal(segment);
    this.emit({ type: "segment.final", segment });
  }

  /** What was missed is said, never made up: the gap is an event of its own
   *  beside the transcript (rule 8). */
  private handleGap(gap: SttGap): void {
    if (this.status === "done" || this.status === "failed" || this.status === "idle") return;
    const startMs = Math.max(0, Math.round(gap.startMs));
    const endMs = Math.round(gap.endMs);
    if (endMs <= startMs) return;
    this.emit({ type: "transcript.gap", gap: { channel: gap.channel, startMs, endMs } });
  }

  private handleEngineError(error: Error, fatal: boolean): void {
    if (fatal) {
      this.stream = undefined;
      this.fail("STT_STREAM_FAILED", error);
    } else {
      // An engine's own code says what happened (a refused key, no credit).
      this.emit({ type: "error", code: errorCode(error) ?? "STT_STREAM_FAILED", message: error.message, fatal: false });
    }
  }

  private fail(code: "STT_OPEN_FAILED" | "STT_STREAM_FAILED", cause: unknown): void {
    if (this.status === "done" || this.status === "failed") return;
    this.status = "failed";
    this.endedAt = this.deps.clock.now();
    const message = cause instanceof Error ? cause.message : String(cause);
    this.emit({ type: "error", code, message, fatal: true });
  }

  private assertCanMove(to: SessionStatus): void {
    if (!TRANSITIONS[this.status].includes(to)) {
      throw new NotetakerError("SESSION_BAD_TRANSITION");
    }
  }

  private moveTo(to: SessionStatus): void {
    this.assertCanMove(to);
    this.status = to;
  }

  /** Adds sessionId and timestamp, then delivers to every listener. A
   *  throwing listener must not break the session or the other listeners. */
  private emit(event: DistributiveOmit<NotetakerEvent, "sessionId" | "at">): void {
    const full: NotetakerEvent = { ...event, sessionId: this.id, at: this.deps.clock.now() };
    for (const listener of this.listeners) {
      try {
        listener(full);
      } catch (e) {
        queueMicrotask(() => {
          throw e;
        });
      }
    }
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
