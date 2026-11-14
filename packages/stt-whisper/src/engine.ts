import type { Channel } from "@notetaker/protocol";
import { NotetakerError, type AudioFrame, type SttCallbacks, type SttEngine, type SttStream, type SttStreamOptions } from "@notetaker/core";
import { decideLanguage, initialLanguage } from "./language.js";
import { WHISPER_LANGUAGES } from "./languages.js";
import { UtteranceSegmenter, type SegmenterConfig, type Utterance } from "./segmenter.js";
import type { WhisperTranscriber } from "./transcriber.js";
import { encodeWav } from "./wav.js";

export interface WhisperEngineOptions {
  segmenter?: Partial<Omit<SegmenterConfig, "sampleRate">>;
  /** Re-transcribe the sentence in progress this often, for live partial
   *  text. 0 turns partials off. Skipped while the transcriber is busy, so
   *  finals are never delayed by partials. */
  interimMs?: number;
  /** Consecutive failed clips before the stream gives up (fatal). */
  maxConsecutiveFailures?: number;
  /** Characters of recent text sent as Whisper's prompt, for continuity. */
  promptChars?: number;
}

/**
 * Live speech-to-text over whisper.cpp. Whisper transcribes finished clips,
 * so the stream cuts audio into utterances at pauses and transcribes each
 * one, in order, through the WhisperTranscriber port.
 */
export class WhisperEngine implements SttEngine {
  readonly id = "whisper-local";
  readonly languages: readonly string[] = Object.keys(WHISPER_LANGUAGES);
  constructor(
    private readonly transcriber: WhisperTranscriber,
    private readonly options: WhisperEngineOptions = {},
  ) {}

  async open(options: SttStreamOptions, callbacks: SttCallbacks): Promise<SttStream> {
    return new WhisperStream(this.transcriber, this.options, options, callbacks);
  }
}

interface ChannelState {
  segmenter: UtteranceSegmenter;
  /** Ms of audio received, the clock for interim scheduling. */
  receivedMs: number;
  lastInterimMs: number;
  recentText: string;
  /** startMs of the utterance whose final was emitted (stale interims are dropped). */
  finalizedThrough: number;
}

class WhisperStream implements SttStream {
  private readonly channels = new Map<Channel, ChannelState>();
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private failures = 0;
  private closed = false;

  constructor(
    private readonly transcriber: WhisperTranscriber,
    private readonly opts: WhisperEngineOptions,
    private readonly stream: SttStreamOptions,
    private readonly cb: SttCallbacks,
  ) {
    for (const channel of stream.channels) {
      this.channels.set(channel, {
        segmenter: new UtteranceSegmenter({ ...opts.segmenter, sampleRate: stream.sampleRate }),
        receivedMs: 0,
        lastInterimMs: 0,
        recentText: "",
        finalizedThrough: -1,
      });
    }
  }

  push(frame: AudioFrame): void {
    if (this.closed) throw new Error("stream closed");
    const state = this.channels.get(frame.channel);
    if (!state) throw new NotetakerError("STT_BAD_CHANNEL");
    state.receivedMs += (frame.samples.length / this.stream.sampleRate) * 1000;

    for (const u of state.segmenter.push(frame.samples)) this.enqueueFinal(frame.channel, state, u);

    const interimMs = this.opts.interimMs ?? 0;
    if (interimMs > 0 && state.segmenter.speaking && this.pending === 0 &&
        state.receivedMs - state.lastInterimMs >= interimMs) {
      const current = state.segmenter.current();
      if (current) {
        state.lastInterimMs = state.receivedMs;
        this.enqueueInterim(frame.channel, state, current);
      }
    }
  }

  async flush(): Promise<void> {
    for (const [channel, state] of this.channels) {
      const u = state.segmenter.flush();
      if (u) this.enqueueFinal(channel, state, u);
    }
    await this.queue;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
  }

  // ------------------------------------------------------------- internals

  private enqueueFinal(channel: Channel, state: ChannelState, u: Utterance): void {
    this.enqueue(async () => {
      const result = await this.transcribe(state, u);
      state.finalizedThrough = u.startMs;
      if (!result || this.closed) return;
      if (result.text !== "") {
        state.recentText = (state.recentText + " " + result.text).slice(-(this.opts.promptChars ?? 200));
      }
      this.cb.onResult({
        channel,
        text: result.text,
        startMs: u.startMs,
        endMs: u.endMs,
        isFinal: true,
        ...(result.language !== undefined && { language: result.language }),
      });
    });
  }

  private enqueueInterim(channel: Channel, state: ChannelState, u: Utterance): void {
    this.enqueue(async () => {
      const result = await this.transcribe(state, u);
      // The utterance may have been finalized while this ran.
      if (!result || this.closed || state.finalizedThrough >= u.startMs || result.text === "") return;
      this.cb.onResult({ channel, text: result.text, startMs: u.startMs, endMs: u.endMs, isFinal: false });
    });
  }

  private enqueue(job: () => Promise<void>): void {
    this.pending++;
    this.queue = this.queue.then(job).finally(() => {
      this.pending--;
    });
  }

  /** One clip through Whisper, with the language rule applied. Returns
   *  undefined when the clip failed (already reported). */
  private async transcribe(state: ChannelState, u: Utterance) {
    const wav = encodeWav(u.samples, this.stream.sampleRate);
    const durationMs = u.endMs - u.startMs;
    const prompt = state.recentText.trim();
    const base = { wav, durationMs, ...(prompt !== "" && { prompt }) };
    try {
      const requested = initialLanguage(this.stream.languages);
      let result = await this.transcriber.transcribe({ ...base, language: requested });
      const decision = decideLanguage(this.stream.languages, requested, result.language, result.languageProbabilities);
      if (decision.kind === "retry") {
        result = await this.transcriber.transcribe({ ...base, language: decision.language });
      }
      this.failures = 0;
      return { text: result.text, language: decision.language ?? result.language };
    } catch (e) {
      this.failures++;
      if (this.closed) return undefined;
      const error = new NotetakerError("STT_STREAM_FAILED", undefined, { cause: e });
      const fatal = this.failures >= (this.opts.maxConsecutiveFailures ?? 3);
      if (fatal) this.closed = true;
      this.cb.onError(error, fatal);
      return undefined;
    }
  }
}
