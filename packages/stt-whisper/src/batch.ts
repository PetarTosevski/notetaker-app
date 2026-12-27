import { BATCH_SAMPLE_RATE, type BatchClip, type BatchTranscriber, type ClipLine } from "@notetaker/core";
import { transcribeInLanguages } from "./language.js";
import type { WhisperTranscriber, WordPiece } from "./transcriber.js";
import { encodeWav } from "./wav.js";

/** A line ends after a sentence, at a pause, or when it gets this long.
 *  Short on purpose: a line gets one speaker, and people take turns at
 *  pauses. The Macedonian fine-tune writes no punctuation to go by. */
const MAX_LINE_MS = 8_000;
const SENTENCE_END = /[.!?…]["'”“»)]*$/;

/** Transcribes finished recordings over whisper.cpp. */
export class WhisperBatchTranscriber implements BatchTranscriber {
  readonly id = "whisper-local";
  constructor(
    private readonly transcriber: WhisperTranscriber,
    readonly model?: string,
  ) {}

  async transcribe(clip: BatchClip): Promise<ClipLine[]> {
    const durationMs = Math.floor((clip.samples.length / BATCH_SAMPLE_RATE) * 1000);
    const prompt = promptFor(clip);
    const result = await transcribeInLanguages(
      this.transcriber,
      { wav: encodeWav(clip.samples, BATCH_SAMPLE_RATE), durationMs, ...(prompt !== "" && { prompt }) },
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

/** Whisper reads at most 224 tokens of prompt and drops the start of a longer
 *  one, which is where the glossary is. Cyrillic takes about a token per two
 *  characters, so the text before the clip gives way. */
const MAX_PROMPT_CHARS = 400;

function promptFor({ glossary = [], previousText = "" }: BatchClip): string {
  if (glossary.length === 0) return previousText;
  const words = `${glossary.join(", ")}.`;
  const room = MAX_PROMPT_CHARS - words.length - 1;
  return room > 0 && previousText !== "" ? `${words} ${previousText.slice(-room)}` : words;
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
