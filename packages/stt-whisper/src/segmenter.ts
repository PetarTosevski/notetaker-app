/**
 * Splits a live audio stream into utterances at pauses, so Whisper (which
 * transcribes finished clips, not streams) gets one sentence-ish clip at a
 * time. Energy-based: cheap, deterministic, no model.
 */

export interface SegmenterConfig {
  sampleRate: number;
  /** Analysis window. */
  windowMs: number;
  /** Absolute RMS (0..1) below which audio is always silence. */
  minRms: number;
  /** Speech = RMS above noiseFloor × this. */
  noiseFactor: number;
  /** Consecutive speech windows needed to start an utterance. */
  startWindows: number;
  /** Silence that ends an utterance. */
  silenceMs: number;
  /** Audio kept before the detected start, so first syllables aren't cut. */
  preRollMs: number;
  /** Silence kept after the last speech. */
  tailMs: number;
  /** Long monologues are cut here so text keeps flowing. */
  maxUtteranceMs: number;
  /** Utterances with less voiced audio than this are dropped (coughs, clicks). */
  minSpeechMs: number;
}

export const DEFAULT_SEGMENTER: SegmenterConfig = {
  sampleRate: 16_000,
  windowMs: 30,
  minRms: 0.008,
  noiseFactor: 3,
  startWindows: 3,
  silenceMs: 700,
  preRollMs: 300,
  tailMs: 200,
  maxUtteranceMs: 15_000,
  minSpeechMs: 250,
};

export interface Utterance {
  startMs: number;
  endMs: number;
  samples: Int16Array;
}

export class UtteranceSegmenter {
  private readonly cfg: SegmenterConfig;
  private readonly win: number;
  private remainder = new Int16Array(0);
  /** Total samples analysed (the stream clock). */
  private pos = 0;
  private noiseFloor: number;

  private preRoll: Int16Array[] = [];
  private speechRun = 0;

  private active: Int16Array[] | undefined;
  private activeStart = 0;
  private voicedWindows = 0;
  private silentWindows = 0;

  constructor(config: Partial<SegmenterConfig> = {}) {
    this.cfg = { ...DEFAULT_SEGMENTER, ...config };
    this.win = Math.round((this.cfg.sampleRate * this.cfg.windowMs) / 1000);
    this.noiseFloor = this.cfg.minRms / this.cfg.noiseFactor;
  }

  /** Feeds audio; returns the utterances that finished inside it. */
  push(samples: Int16Array): Utterance[] {
    const out: Utterance[] = [];
    const all = concat([this.remainder, samples]);
    let i = 0;
    for (; i + this.win <= all.length; i += this.win) {
      const u = this.window(all.subarray(i, i + this.win));
      if (u) out.push(u);
    }
    this.remainder = all.slice(i);
    return out;
  }

  /** Ends the stream: returns the utterance in progress, if it has speech. */
  flush(): Utterance | undefined {
    if (this.remainder.length > 0 && this.active) this.active.push(this.remainder);
    this.remainder = new Int16Array(0);
    return this.close(0);
  }

  /** True while an utterance is open. */
  get speaking(): boolean {
    return this.active !== undefined;
  }

  /** The open utterance so far, for interim transcription. */
  current(): Utterance | undefined {
    if (!this.active) return undefined;
    const samples = concat(this.active);
    return { startMs: this.ms(this.activeStart), endMs: this.ms(this.activeStart + samples.length), samples };
  }

  // ------------------------------------------------------------- internals

  private window(w: Int16Array): Utterance | undefined {
    const level = rms(w);
    const isSpeech = level > Math.max(this.cfg.minRms, this.noiseFloor * this.cfg.noiseFactor);
    this.pos += w.length;

    if (!this.active) {
      if (!isSpeech) this.noiseFloor = this.noiseFloor * 0.95 + level * 0.05;
      this.preRoll.push(w.slice());
      const keep = Math.ceil(this.cfg.preRollMs / this.cfg.windowMs) + this.cfg.startWindows;
      if (this.preRoll.length > keep) this.preRoll.shift();
      this.speechRun = isSpeech ? this.speechRun + 1 : 0;
      if (this.speechRun >= this.cfg.startWindows) {
        this.active = this.preRoll;
        this.activeStart = this.pos - this.preRoll.length * this.win;
        this.preRoll = [];
        this.voicedWindows = this.speechRun;
        this.silentWindows = 0;
        this.speechRun = 0;
      }
      return undefined;
    }

    this.active.push(w.slice());
    if (isSpeech) {
      this.voicedWindows++;
      this.silentWindows = 0;
    } else {
      this.silentWindows++;
    }

    const silentMs = this.silentWindows * this.cfg.windowMs;
    if (silentMs >= this.cfg.silenceMs) {
      const dropWindows = Math.max(0, this.silentWindows - Math.ceil(this.cfg.tailMs / this.cfg.windowMs));
      return this.close(dropWindows);
    }
    if (this.active.length * this.cfg.windowMs >= this.cfg.maxUtteranceMs) {
      // Cut a long monologue and keep listening: the speech that follows
      // collects in the pre-roll and opens the next utterance, losing nothing.
      return this.close(0);
    }
    return undefined;
  }

  private close(dropTrailingWindows: number): Utterance | undefined {
    const active = this.active;
    this.active = undefined;
    this.preRoll = [];
    this.speechRun = 0;
    if (!active) return undefined;
    const kept = active.slice(0, active.length - dropTrailingWindows);
    const voicedMs = this.voicedWindows * this.cfg.windowMs;
    if (voicedMs < this.cfg.minSpeechMs) return undefined;
    const samples = concat(kept);
    return { startMs: this.ms(this.activeStart), endMs: this.ms(this.activeStart + samples.length), samples };
  }

  private ms(samples: number): number {
    return Math.round((samples / this.cfg.sampleRate) * 1000);
  }
}

function rms(w: Int16Array): number {
  let sum = 0;
  for (const s of w) sum += s * s;
  return Math.sqrt(sum / w.length) / 32768;
}

function concat(parts: readonly Int16Array[]): Int16Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Int16Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
