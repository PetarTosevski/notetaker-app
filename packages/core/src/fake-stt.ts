import type { Channel } from "@notetaker/protocol";
import {
  frameDurationMs,
  type AudioFrame,
  type SttCallbacks,
  type SttEngine,
  type SttResult,
  type SttStream,
  type SttStreamOptions,
} from "./stt.js";

/** A scripted utterance. It is emitted as a partial once the channel's audio
 *  passes `startMs`, and as a final once it passes `endMs` (or on flush). */
export interface FakeUtterance {
  channel?: Channel;
  text: string;
  startMs: number;
  endMs: number;
  speaker?: string;
}

/**
 * Deterministic engine for tests and UI development. It ignores the audio
 * content and only uses the amount of audio pushed per channel as a clock.
 */
export class FakeSttEngine implements SttEngine {
  readonly id = "fake";
  constructor(private readonly script: FakeUtterance[]) {}

  async open(_options: SttStreamOptions, callbacks: SttCallbacks): Promise<SttStream> {
    return new FakeSttStream(this.script, callbacks);
  }
}

class FakeSttStream implements SttStream {
  private readonly elapsed = new Map<Channel, number>();
  private readonly pending: FakeUtterance[];
  private readonly partialSent = new Set<FakeUtterance>();
  private closed = false;

  constructor(script: FakeUtterance[], private readonly cb: SttCallbacks) {
    this.pending = [...script].sort((a, b) => a.startMs - b.startMs);
  }

  push(frame: AudioFrame): void {
    if (this.closed) throw new Error("stream closed");
    const now = (this.elapsed.get(frame.channel) ?? 0) + frameDurationMs(frame);
    this.elapsed.set(frame.channel, now);

    for (const u of [...this.pending]) {
      if ((u.channel ?? "mic") !== frame.channel) continue;
      if (now >= u.endMs) {
        this.emitFinal(u);
      } else if (now >= u.startMs && !this.partialSent.has(u)) {
        this.partialSent.add(u);
        this.cb.onResult(this.result(u, false));
      }
    }
  }

  async flush(): Promise<void> {
    // Only utterances that had started are flushed, like a real engine
    // finishing the sentence it was in the middle of.
    for (const u of [...this.pending]) {
      if (this.partialSent.has(u)) this.emitFinal(u);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private emitFinal(u: FakeUtterance): void {
    this.pending.splice(this.pending.indexOf(u), 1);
    this.cb.onResult(this.result(u, true));
  }

  private result(u: FakeUtterance, isFinal: boolean): SttResult {
    return {
      channel: u.channel ?? "mic",
      text: u.text,
      startMs: u.startMs,
      endMs: u.endMs,
      isFinal,
      ...(u.speaker !== undefined && { speaker: u.speaker }),
    };
  }
}
