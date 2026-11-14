import type { Channel } from "@notetaker/protocol";

/** A block of mono 16-bit PCM audio from one channel. */
export interface AudioFrame {
  channel: Channel;
  sampleRate: number;
  samples: Int16Array;
}

/** One recognition result from an engine. Offsets are on the session's
 *  audio timeline for that channel. */
export interface SttResult {
  channel: Channel;
  text: string;
  startMs: number;
  endMs: number;
  /** false = may still change (partial); true = settled. */
  isFinal: boolean;
  speaker?: string;
  /** Language code the text was transcribed as, when known. */
  language?: string;
  confidence?: number;
}

export interface SttCallbacks {
  onResult(result: SttResult): void;
  /** fatal = the stream is dead and the session cannot continue. */
  onError(error: Error, fatal: boolean): void;
}

export interface SttStreamOptions {
  sampleRate: number;
  channels: Channel[];
  /** Expected languages: [] = auto-detect, [x] = force x, several = auto-detect among them. */
  languages: string[];
}

/** A live recognition stream for one session. */
export interface SttStream {
  push(frame: AudioFrame): void;
  /** Emit finals for anything still buffered, then resolve. */
  flush(): Promise<void>;
  close(): Promise<void>;
}

/** A speech-to-text backend (local Whisper, Deepgram, ...). */
export interface SttEngine {
  readonly id: string;
  /** Which model the engine runs, for people ("Large turbo"); optional. */
  readonly model?: string | undefined;
  /** Language codes the engine can transcribe; omitted means any. A
   *  session with a code outside this list is refused before it starts. */
  readonly languages?: readonly string[];
  open(options: SttStreamOptions, callbacks: SttCallbacks): Promise<SttStream>;
}

export function frameDurationMs(frame: AudioFrame): number {
  return (frame.samples.length / frame.sampleRate) * 1000;
}
