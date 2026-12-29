import { BATCH_SAMPLE_RATE, type BatchClip, type BatchTranscriber, type ClipLine } from "@notetaker/core";
import { transcribeInLanguages } from "./language.js";
import type { WhisperTranscriber, WordPiece } from "./transcriber.js";
import { encodeWav } from "./wav.js";

/** A line ends after a sentence, at a pause, or when it gets this long.
 *  Short on purpose: a line gets one speaker, and people take turns at
 *  pauses. The Macedonian fine-tune writes no punctuation to go by. */
const MAX_LINE_MS = 8_000;
const SENTENCE_END = /[.!?…]["'”“»)]*$/;

/** A clip this long with this little text, while people are audibly
 *  talking, lost its speech: in a real 4-hour game such clips came back as
 *  "..." or one short line, and each half heard alone gave the text
 *  (2026-12-29, mnt-2b1.19). */
const THIN_FROM_MS = 15_000;
const THIN_CHARS_PER_SECOND = 4;
/** Share of 20 ms frames that are louder than a quiet room. The clips that
 *  were only quiet had 0.11 to 0.13; the ones with lost speech 0.5 and up. */
const TALKING_SHARE = 0.3;
const LOUD_RMS = 300;
/** The halves replace the whole only when they say clearly more. */
const WORTH_CHARS = 20;

/** Transcribes finished recordings over whisper.cpp. */
export class WhisperBatchTranscriber implements BatchTranscriber {
  readonly id = "whisper-local";
  constructor(
    private readonly transcriber: WhisperTranscriber,
    readonly model?: string,
  ) {}

  async transcribe(clip: BatchClip): Promise<ClipLine[]> {
    const whole = await this.hear(clip);
    const durationMs = (clip.samples.length / BATCH_SAMPLE_RATE) * 1000;
    const thin = durationMs >= THIN_FROM_MS && chars(whole) < (THIN_CHARS_PER_SECOND * durationMs) / 1000;
    if (!thin || talkingShare(clip.samples) < TALKING_SHARE) return whole;
    // Whisper can lose a whole window over how it starts; each half starts
    // somewhere else. Cut at a pause, so no word is split.
    const at = splitAt(clip.samples);
    const atMs = Math.round((at / BATCH_SAMPLE_RATE) * 1000);
    const first = await this.hear({ ...clip, samples: clip.samples.subarray(0, at) });
    const second = await this.hear({ ...clip, samples: clip.samples.subarray(at) });
    const halves = [...first, ...second.map((l) => ({ ...l, startMs: l.startMs + atMs, endMs: l.endMs + atMs }))];
    return chars(halves) >= chars(whole) + WORTH_CHARS ? halves : whole;
  }

  private async hear(clip: BatchClip): Promise<ClipLine[]> {
    const durationMs = Math.floor((clip.samples.length / BATCH_SAMPLE_RATE) * 1000);
    // Only names go in as a prompt, never the text before the clip: with it,
    // and with a shortened window, one clip in seven of a real 4-hour game
    // came back nearly empty (2026-12-27, mnt-2b1.17).
    const prompt = clip.glossary?.length ? `${clip.glossary.join(", ")}.` : "";
    const result = await transcribeInLanguages(
      this.transcriber,
      { wav: encodeWav(clip.samples, BATCH_SAMPLE_RATE), durationMs, fullWindow: true, ...(prompt !== "" && { prompt }) },
      clip.languages,
    );
    const language = result.language !== undefined ? { language: result.language } : {};
    const pieces = result.pieces ?? result.words ?? [];
    if (pieces.length === 0) {
      return result.text === "" ? [] : [{ text: result.text, startMs: 0, endMs: durationMs, ...language }];
    }
    return toLines(pieces, findPauses(clip.samples), durationMs).map((l) => ({ ...l, ...language }));
  }
}

const chars = (lines: readonly ClipLine[]) => lines.reduce((n, l) => n + l.text.replace(/[\s.…]/g, "").length, 0);

/** How much of the clip somebody is audibly talking, 0..1. */
function talkingShare(samples: Int16Array): number {
  const size = BATCH_SAMPLE_RATE / 50;
  let loud = 0;
  let frames = 0;
  for (let i = 0; i + size <= samples.length; i += size) {
    let sum = 0;
    for (let j = i; j < i + size; j++) sum += samples[j]! * samples[j]!;
    frames += 1;
    if (Math.sqrt(sum / size) > LOUD_RMS) loud += 1;
  }
  return frames === 0 ? 0 : loud / frames;
}

/** The sample to cut a clip in two at: the pause closest to the middle
 *  within its middle third, else the middle itself. */
function splitAt(samples: Int16Array): number {
  const durationMs = (samples.length / BATCH_SAMPLE_RATE) * 1000;
  const middles = findPauses(samples)
    .map((p) => (p.startMs + p.endMs) / 2)
    .filter((ms) => ms >= durationMs / 3 && ms <= (2 * durationMs) / 3)
    .sort((a, b) => Math.abs(a - durationMs / 2) - Math.abs(b - durationMs / 2));
  return Math.round(((middles[0] ?? durationMs / 2) * BATCH_SAMPLE_RATE) / 1000);
}

export interface Pause {
  startMs: number;
  endMs: number;
}

/** Groups words into lines a person can read and click. Whisper's word times
 *  run on through silence, so pauses come from the audio: each one ends a
 *  line at the word boundary closest to its middle. */
export function toLines(pieces: readonly WordPiece[], pauses: readonly Pause[], durationMs: number): ClipLine[] {
  const breaks = new Set<number>();
  for (const pause of pauses) {
    const middle = (pause.startMs + pause.endMs) / 2;
    let best: number | undefined;
    let distance = Infinity;
    for (let i = 1; i < pieces.length; i++) {
      const at = (pieces[i - 1]!.endMs + pieces[i]!.startMs) / 2;
      if (at < pause.startMs - TIME_SLACK_MS || at > pause.endMs + TIME_SLACK_MS || Math.abs(at - middle) >= distance) continue;
      best = i;
      distance = Math.abs(at - middle);
    }
    if (best !== undefined) breaks.add(best);
  }

  const lines: ClipLine[] = [];
  let floor = 0;
  for (const [i, w] of pieces.entries()) {
    // Whisper's times can overlap a little or run past the clip.
    const startMs = Math.min(durationMs, Math.max(floor, w.startMs));
    const endMs = Math.min(durationMs, Math.max(startMs, w.endMs));
    floor = startMs;
    const line = lines.at(-1);
    const glued = w.glued === true && !breaks.has(i);
    const fits = line && !breaks.has(i) && !SENTENCE_END.test(line.text) && endMs - line.startMs <= MAX_LINE_MS;
    if (line && (glued || fits)) {
      line.text += glued ? w.text : ` ${w.text}`;
      line.endMs = Math.max(line.endMs, endMs);
    } else {
      lines.push({ text: w.text, startMs, endMs });
    }
  }
  return lines;
}

const WINDOW_MS = 30;
const MIN_PAUSE_MS = 400;
/** How far Whisper's word times may be off. */
const TIME_SLACK_MS = 200;
/** Quiet is relative to the speech around it: people at one table differ in
 *  loudness by far more than speech differs from a pause. */
const AROUND_MS = 3_000;
const QUIET = 0.15;

/** Stretches much quieter than the speech both before and after them. */
export function findPauses(samples: Int16Array): Pause[] {
  const size = (BATCH_SAMPLE_RATE * WINDOW_MS) / 1000;
  const levels: number[] = [];
  for (let i = 0; i + size <= samples.length; i += size) {
    let sum = 0;
    for (let j = i; j < i + size; j++) sum += samples[j]! * samples[j]!;
    levels.push(Math.sqrt(sum / size));
  }
  const reach = AROUND_MS / WINDOW_MS;
  const loudest = (from: number, to: number) => {
    let max = 0;
    for (let i = Math.max(0, from); i < Math.min(levels.length, to); i++) max = Math.max(max, levels[i]!);
    return max;
  };
  const pauses: Pause[] = [];
  let start = -1;
  for (let i = 0; i <= levels.length; i++) {
    const quiet = i < levels.length && levels[i]! < QUIET * Math.min(loudest(i - reach, i), loudest(i + 1, i + 1 + reach));
    if (quiet && start < 0) start = i;
    if (!quiet && start >= 0) {
      if ((i - start) * WINDOW_MS >= MIN_PAUSE_MS) pauses.push({ startMs: start * WINDOW_MS, endMs: i * WINDOW_MS });
      start = -1;
    }
  }
  return pauses;
}
