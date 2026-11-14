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
  /** Once an utterance is longer than silenceRampFromMs, the silence that
   *  ends it shrinks linearly to minSilenceMs at maxUtteranceMs, so a long
   *  monologue ends at a short pause before it hits the hard limit. */
  silenceRampFromMs: number;
  minSilenceMs: number;
  /** Audio kept before the detected start, so first syllables aren't cut. */
  preRollMs: number;
  /** Silence kept after the last speech. */
  tailMs: number;
  /** Long monologues are cut here so text keeps flowing. Kept under
   *  Whisper's 30 s window. */
  maxUtteranceMs: number;
  /** At the limit the cut goes into the quietest window of this last
   *  stretch (a gap between words), not wherever the limit falls. */
  cutSearchMs: number;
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
  silenceRampFromMs: 10_000,
  minSilenceMs: 200,
  preRollMs: 300,
  tailMs: 200,
  maxUtteranceMs: 25_000,
  cutSearchMs: 2_000,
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

  /** The open utterance's windows, with each window's level and speech flag. */
  private active: Int16Array[] | undefined;
  private levels: number[] = [];
  private voiced: boolean[] = [];
  private activeStart = 0;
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
    if (this.remainder.length > 0 && this.active) {
      this.active.push(this.remainder);
      this.voiced.push(false);
    }
    this.remainder = new Int16Array(0);
    return this.close(this.active?.length ?? 0);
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
        this.levels = this.preRoll.map(rms);
        // The last startWindows windows were speech; earlier pre-roll counts as quiet.
        this.voiced = this.preRoll.map((_, i) => i >= this.preRoll.length - this.speechRun);
        this.activeStart = this.pos - this.preRoll.length * this.win;
        this.preRoll = [];
        this.silentWindows = 0;
        this.speechRun = 0;
      }
      return undefined;
    }

    this.active.push(w.slice());
    this.levels.push(level);
    this.voiced.push(isSpeech);
    this.silentWindows = isSpeech ? 0 : this.silentWindows + 1;

    const lengthMs = this.active.length * this.cfg.windowMs;
    if (this.silentWindows * this.cfg.windowMs >= this.silenceNeeded(lengthMs)) {
      const dropWindows = Math.max(0, this.silentWindows - Math.ceil(this.cfg.tailMs / this.cfg.windowMs));
      return this.close(this.active.length - dropWindows);
    }
    if (lengthMs >= this.cfg.maxUtteranceMs) return this.cutAtQuietest();
    return undefined;
  }

  /** Silence that ends an utterance of this length (see silenceRampFromMs). */
  private silenceNeeded(lengthMs: number): number {
    const { silenceMs, minSilenceMs, silenceRampFromMs, maxUtteranceMs } = this.cfg;
    if (lengthMs <= silenceRampFromMs || maxUtteranceMs <= silenceRampFromMs) return silenceMs;
    const t = Math.min(1, (lengthMs - silenceRampFromMs) / (maxUtteranceMs - silenceRampFromMs));
    return silenceMs - (silenceMs - minSilenceMs) * t;
  }

  /** At the length limit: ends the utterance after the quietest window of
   *  the last cutSearchMs (the latest one on a tie) and keeps the windows
   *  after it open as the next utterance, so no audio is lost or repeated. */
  private cutAtQuietest(): Utterance | undefined {
    const n = this.levels.length;
    const search = Math.max(1, Math.min(n, Math.round(this.cfg.cutSearchMs / this.cfg.windowMs)));
    let cut = n - 1;
    for (let i = n - 1; i >= n - search; i--) {
      if (this.levels[i]! < this.levels[cut]!) cut = i;
    }
    const carry = { windows: this.active!.slice(cut + 1), levels: this.levels.slice(cut + 1), voiced: this.voiced.slice(cut + 1) };
    const nextStart = this.activeStart + (cut + 1) * this.win;
    const out = this.close(cut + 1);
    if (carry.windows.length > 0) {
      this.active = carry.windows;
      this.levels = carry.levels;
      this.voiced = carry.voiced;
      this.activeStart = nextStart;
      const lastVoiced = carry.voiced.lastIndexOf(true);
      this.silentWindows = carry.voiced.length - 1 - lastVoiced;
    }
    return out;
  }

  /** Ends the open utterance, keeping its first `keepWindows` windows.
   *  Returns it unless it holds too little speech. */
  private close(keepWindows: number): Utterance | undefined {
    const active = this.active;
    const voiced = this.voiced;
    this.active = undefined;
    this.levels = [];
    this.voiced = [];
    this.preRoll = [];
    this.speechRun = 0;
    if (!active) return undefined;
    const voicedMs = voiced.slice(0, keepWindows).filter(Boolean).length * this.cfg.windowMs;
    if (voicedMs < this.cfg.minSpeechMs) return undefined;
    const samples = concat(active.slice(0, keepWindows));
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
