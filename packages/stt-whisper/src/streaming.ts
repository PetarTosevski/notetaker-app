import type { Channel } from "@notetaker/protocol";
import { NotetakerError, type AudioFrame, type SttCallbacks, type SttEngine, type SttStream, type SttStreamOptions } from "@notetaker/core";
import { transcribeInLanguages } from "./language.js";
import { WHISPER_LANGUAGES } from "./languages.js";
import { UtteranceSegmenter, type SegmenterConfig } from "./segmenter.js";
import type { TimedWord, WhisperTranscriber } from "./transcriber.js";
import { encodeWav } from "./wav.js";

export interface WhisperStreamingOptions {
  /** Energy VAD settings; it decides when there is speech and when a pause
   *  ends it. Its length limit is not used. */
  vad?: Partial<Pick<SegmenterConfig, "minRms" | "noiseFactor" | "startWindows" | "silenceMs" | "preRollMs">>;
  /** New audio needed before another pass over the buffer. */
  stepMs?: number;
  /** A buffer longer than this is trimmed at the end of the last finalized sentence. */
  trimAtMs?: number;
  /** Hard cap: the agreed words (or, if
   *  none, all but the last word) are finalized and the buffer is trimmed
   *  after them. A pass can see up to maxBufferMs + stepMs, which must stay
   *  under Whisper's 30 s window. */
  maxBufferMs?: number;
  /** Consecutive failed passes before the stream gives up (fatal). */
  maxConsecutiveFailures?: number;
  /** Characters of finalized text sent as Whisper's prompt, for continuity. */
  promptChars?: number;
  /** The model whisper-server loaded, for people ("Large turbo"). */
  model?: string;
}

/**
 * Live speech-to-text over whisper.cpp without fixed clips ("LocalAgreement",
 * after Macháček et al., whisper_streaming). Each channel keeps a growing
 * buffer that is transcribed again whenever the previous pass is done and
 * enough new audio has arrived. Words that two passes in a row agree on are
 * finalized; the rest is shown as interim text. The buffer is only ever cut
 * at a finalized word's end, so a word is never split between two clips.
 *
 * Passes run one at a time, so a slow machine gets fewer, longer passes
 * instead of a growing queue.
 */
export class WhisperStreamingEngine implements SttEngine {
  readonly id = "whisper-local-streaming";
  readonly languages: readonly string[] = Object.keys(WHISPER_LANGUAGES);
  readonly model: string | undefined;
  constructor(
    private readonly transcriber: WhisperTranscriber,
    private readonly options: WhisperStreamingOptions = {},
  ) {
    this.model = options.model;
  }

  async open(options: SttStreamOptions, callbacks: SttCallbacks): Promise<SttStream> {
    return new StreamingStream(this.transcriber, this.options, options, callbacks);
  }
}

type PassKind = "step" | "final";

/** The buffer as it was when a pass was scheduled (times on the channel timeline). */
interface Snapshot {
  samples: Int16Array;
  startMs: number;
  endMs: number;
}

interface ChannelState {
  vad: UtteranceSegmenter;
  /** Audio not yet trimmed, starting at bufferStartMs on the channel timeline. */
  buffer: Int16Array;
  bufferStartMs: number;
  /** Words finalized but not yet emitted (the sentence in progress). */
  sentence: TimedWord[];
  /** End of the last finalized word; words of later passes before it are dropped. */
  committedEndMs: number;
  /** End of the last emitted final; the buffer may be trimmed up to here. */
  emittedEndMs: number;
  /** The previous pass's unconfirmed words. */
  hypothesis: TimedWord[];
  /** Buffer end at the last scheduled pass. */
  lastPassEndMs: number;
  scheduled: boolean;
  recentText: string;
  language: string | undefined;
}

class StreamingStream implements SttStream {
  private readonly channels = new Map<Channel, ChannelState>();
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private failures = 0;
  private closed = false;

  constructor(
    private readonly transcriber: WhisperTranscriber,
    private readonly opts: WhisperStreamingOptions,
    private readonly stream: SttStreamOptions,
    private readonly cb: SttCallbacks,
  ) {
    for (const channel of stream.channels) {
      this.channels.set(channel, {
        vad: new UtteranceSegmenter({
          ...opts.vad,
          sampleRate: stream.sampleRate,
          maxUtteranceMs: Number.MAX_SAFE_INTEGER,
          silenceRampFromMs: Number.MAX_SAFE_INTEGER,
        }),
        buffer: new Int16Array(0),
        bufferStartMs: 0,
        sentence: [],
        committedEndMs: 0,
        emittedEndMs: 0,
        hypothesis: [],
        lastPassEndMs: 0,
        scheduled: false,
        recentText: "",
        language: undefined,
      });
    }
  }

  push(frame: AudioFrame): void {
    if (this.closed) throw new Error("stream closed");
    const state = this.channels.get(frame.channel);
    if (!state) throw new NotetakerError("STT_BAD_CHANNEL");
    state.buffer = concat(state.buffer, frame.samples);

    const paused = state.vad.push(frame.samples).length > 0;
    if (paused) {
      this.schedule(frame.channel, state, "final");
      return;
    }
    if (!state.vad.speaking && !this.hasOpenText(state)) {
      // Nothing to say: keep only enough audio to cover the VAD's pre-roll.
      this.trimTo(state, this.bufferEndMs(state) - this.keepIdleMs());
      return;
    }
    // Passes that agree must be a step apart, or both still guess the same last word.
    const end = this.bufferEndMs(state);
    if (end - state.lastPassEndMs < (this.opts.stepMs ?? 1000)) return;
    if (end - state.bufferStartMs >= (this.opts.maxBufferMs ?? 25_000)) {
      this.schedule(frame.channel, state, "cap");
    } else if (this.pending === 0) {
      this.schedule(frame.channel, state, "step");
    }
  }

  async flush(): Promise<void> {
    for (const [channel, state] of this.channels) {
      if (state.vad.speaking || this.hasOpenText(state)) this.schedule(channel, state, "final");
      state.vad.flush();
    }
    await this.queue;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
  }

  // ------------------------------------------------------------- internals

  private hasOpenText(state: ChannelState): boolean {
    return state.sentence.length > 0 || state.hypothesis.length > 0;
  }

  private bufferEndMs(state: ChannelState): number {
    return state.bufferStartMs + this.ms(state.buffer.length);
  }

  private keepIdleMs(): number {
    return (this.opts.vad?.preRollMs ?? 300) + 200;
  }

  /** Queues one pass over the buffer as it is now. "step" and "cap" are
   *  skipped while another pass for the channel waits; "final" always runs. */
  private schedule(channel: Channel, state: ChannelState, kind: PassKind | "cap"): void {
    if (kind !== "final" && state.scheduled) return;
    const snapshot = { samples: state.buffer, startMs: state.bufferStartMs, endMs: this.bufferEndMs(state) };
    state.lastPassEndMs = this.bufferEndMs(state);
    state.scheduled = true;
    this.pending++;
    this.queue = this.queue
      .then(() => this.pass(channel, state, snapshot, kind))
      .finally(() => {
        this.pending--;
        state.scheduled = false;
      });
  }

  private async pass(
    channel: Channel,
    state: ChannelState,
    snapshot: Snapshot,
    kind: PassKind | "cap",
  ): Promise<void> {
    if (this.closed) return;
    const words = await this.transcribe(state, snapshot);
    if (words === undefined || this.closed) return;

    // Words already finalized by an earlier pass are dropped by time.
    const fresh = words.filter((w) => (w.startMs + w.endMs) / 2 > state.committedEndMs);
    let agreed = fresh.slice(0, commonPrefix(fresh, state.hypothesis));
    if (kind === "final") agreed = fresh;
    // At the cap with nothing agreed, settle for all but the last word.
    else if (kind === "cap" && agreed.length === 0) agreed = fresh.slice(0, -1);
    state.hypothesis = fresh.slice(agreed.length);
    this.commit(channel, state, agreed);

    if (kind !== "step") this.emitSentence(channel, state);
    if (kind === "final") state.hypothesis = [];

    const open = [...state.sentence, ...state.hypothesis];
    if (open.length > 0) {
      this.cb.onResult({
        channel,
        text: joinWords(open),
        startMs: Math.round(open[0]!.startMs),
        endMs: Math.round(open.at(-1)!.endMs),
        isFinal: false,
      });
    }
    this.trimAfterPass(state, kind, snapshot, fresh.length === 0);
  }

  /** Adds finalized words to the sentence and emits each sentence that ends. */
  private commit(channel: Channel, state: ChannelState, words: readonly TimedWord[]): void {
    for (const w of words) {
      state.sentence.push(w);
      state.committedEndMs = w.endMs;
      if (/[.?!…]["')\]]*$/.test(w.text)) this.emitSentence(channel, state);
    }
  }

  private emitSentence(channel: Channel, state: ChannelState): void {
    if (state.sentence.length === 0) return;
    const text = joinWords(state.sentence);
    const startMs = state.sentence[0]!.startMs;
    const endMs = state.sentence.at(-1)!.endMs;
    state.sentence = [];
    state.emittedEndMs = endMs;
    state.recentText = (state.recentText + " " + text).slice(-(this.opts.promptChars ?? 200));
    this.cb.onResult({
      channel,
      text,
      startMs: Math.round(startMs),
      endMs: Math.round(endMs),
      isFinal: true,
      ...(state.language !== undefined && { language: state.language }),
    });
  }

  private trimAfterPass(state: ChannelState, kind: PassKind | "cap", snapshot: Snapshot, heardNothing: boolean): void {
    // A final pass settled everything it heard, and a cap pass that heard no
    // words found only noise: drop that audio, keeping a pre-roll's worth
    // before the snapshot's end. Audio that arrived during the pass stays.
    if (kind === "final" || (kind === "cap" && heardNothing)) {
      this.trimTo(state, Math.max(state.emittedEndMs, snapshot.endMs - this.keepIdleMs()));
    } else if (kind === "cap" || this.bufferEndMs(state) - state.bufferStartMs > (this.opts.trimAtMs ?? 15_000)) {
      this.trimTo(state, state.emittedEndMs);
    }
  }

  /** Drops buffered audio before `ms` (never past the buffer's end). */
  private trimTo(state: ChannelState, ms: number): void {
    const drop = Math.min(state.buffer.length, Math.max(0, Math.round(((ms - state.bufferStartMs) * this.stream.sampleRate) / 1000)));
    if (drop === 0) return;
    state.buffer = state.buffer.slice(drop);
    state.bufferStartMs += this.ms(drop);
  }

  /** One pass through Whisper. Returns words on the channel timeline, or
   *  undefined when the pass failed (already reported). */
  private async transcribe(state: ChannelState, snapshot: Snapshot): Promise<TimedWord[] | undefined> {
    const durationMs = this.ms(snapshot.samples.length);
    if (durationMs === 0) return [];
    const prompt = state.recentText.trim();
    try {
      const result = await transcribeInLanguages(
        this.transcriber,
        { wav: encodeWav(snapshot.samples, this.stream.sampleRate), durationMs, ...(prompt !== "" && { prompt }) },
        this.stream.languages,
      );
      this.failures = 0;
      if (result.language !== undefined) state.language = result.language;
      return (result.words ?? []).map((w) => ({ ...w, startMs: w.startMs + snapshot.startMs, endMs: w.endMs + snapshot.startMs }));
    } catch (e) {
      this.failures++;
      if (this.closed) return undefined;
      const fatal = this.failures >= (this.opts.maxConsecutiveFailures ?? 3);
      if (fatal) this.closed = true;
      this.cb.onError(new NotetakerError("STT_STREAM_FAILED", undefined, { cause: e }), fatal);
      return undefined;
    }
  }

  private ms(samples: number): number {
    return (samples / this.stream.sampleRate) * 1000;
  }
}

/** Number of leading words two hypotheses agree on (case and punctuation ignored). */
export function commonPrefix(a: readonly TimedWord[], b: readonly TimedWord[]): number {
  let i = 0;
  while (i < a.length && i < b.length && norm(a[i]!.text) === norm(b[i]!.text)) i++;
  return i;
}

function norm(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
}

function joinWords(words: readonly TimedWord[]): string {
  return words.map((w) => w.text).join(" ");
}

function concat(a: Int16Array, b: Int16Array): Int16Array {
  const out = new Int16Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
