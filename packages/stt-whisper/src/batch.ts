import { BATCH_SAMPLE_RATE, type BatchClip, type BatchTranscriber, type ClipLine } from "@notetaker/core";
import { transcribeInLanguages } from "./language.js";
import type { TimedWord, WhisperTranscriber } from "./transcriber.js";
import { encodeWav } from "./wav.js";

/** A line ends with a Whisper segment or a sentence, at a pause, or when it gets this long.
 *  Short on purpose: a line gets one speaker, and people take turns at
 *  pauses. The Macedonian fine-tune writes no punctuation to go by. */
const PAUSE_MS = 400;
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
    const result = await transcribeInLanguages(
      this.transcriber,
      { wav: encodeWav(clip.samples, BATCH_SAMPLE_RATE), durationMs, ...(clip.previousText !== undefined && { prompt: clip.previousText }) },
      clip.languages,
    );
    const language = result.language !== undefined ? { language: result.language } : {};
    if (!result.words || result.words.length === 0) {
      return result.text === "" ? [] : [{ text: result.text, startMs: 0, endMs: durationMs, ...language }];
    }
    return toLines(result.words, durationMs).map((l) => ({ ...l, ...language }));
  }
}

/** Groups words into lines a person can read and click. */
export function toLines(words: readonly TimedWord[], durationMs: number): ClipLine[] {
  const lines: ClipLine[] = [];
  let open = false;
  let floor = 0;
  for (const w of words) {
    // Whisper's times can overlap a little or run past the clip.
    const startMs = Math.min(durationMs, Math.max(floor, w.startMs));
    const endMs = Math.min(durationMs, Math.max(startMs, w.endMs));
    floor = startMs;
    const line = lines.at(-1);
    if (open && line && !w.startsSegment && startMs - line.endMs < PAUSE_MS && endMs - line.startMs <= MAX_LINE_MS) {
      line.text += ` ${w.text}`;
      line.endMs = Math.max(line.endMs, endMs);
    } else {
      lines.push({ text: w.text, startMs, endMs });
    }
    open = !SENTENCE_END.test(w.text);
  }
  return lines;
}
