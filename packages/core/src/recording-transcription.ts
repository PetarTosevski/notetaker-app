import type { Channel } from "@notetaker/protocol";
import { NotetakerError } from "./errors.js";
import { withoutEcho } from "./echo.js";

/** Sample rate of recorded audio handed to a BatchTranscriber. */
export const BATCH_SAMPLE_RATE = 16_000;

export interface BatchClip {
  samples: Int16Array;
  /** Expected languages: [] = detect, [x] = force x, several = detect among them. */
  languages: readonly string[];
  /** Names and words that may be said, spelled right. A hint, not a filter. */
  glossary?: readonly string[];
}

/** Text with its time inside the clip. */
export interface ClipLine {
  text: string;
  startMs: number;
  endMs: number;
  language?: string;
}

/** Clips are this long at most unless the transcriber names another length. */
export const DEFAULT_CLIP_MS = 28_000;

/** Port: turns finished audio into text, one clip at a time.
 *  Unlike an SttEngine it may be slower than real time. */
export interface BatchTranscriber {
  readonly id: string;
  readonly model?: string | undefined;
  /** The longest clip it wants, for one that hears better with more around
   *  a sentence. Without it clips are at most 28 s, Whisper's window. */
  readonly maxClipMs?: number | undefined;
  transcribe(clip: BatchClip): Promise<ClipLine[]>;
}

/** One uninterrupted stretch of a recorded channel. */
export interface RecordedPart {
  id: string;
  channel: Channel;
  /** On the session's timeline. */
  startMs: number;
  durationMs: number;
}

/** Port: the audio of a stored recording. */
export interface RecordingSource {
  parts: readonly RecordedPart[];
  /** 16 kHz mono PCM, in blocks of any size. Always the same for a part. */
  pcm(part: RecordedPart): AsyncIterable<Int16Array>;
}

export interface TranscriptLine extends ClipLine {
  channel: Channel;
}

/** A finished clip; `lines` are on the session's timeline. */
export interface DoneClip {
  partId: string;
  /** Start inside the part: with the part id, this identifies the clip. */
  startMs: number;
  endMs: number;
  /** `speaker`: the label a service gave, where it tells speakers apart. */
  lines: (TranscriptLine & { speaker?: string })[];
}

/** Port: finished clips survive a restart, so the job goes on from there. */
export interface ClipLog {
  load(): Promise<DoneClip[]>;
  append(clip: DoneClip): Promise<void>;
}

export interface TranscribeRecordingOptions {
  source: RecordingSource;
  transcriber: BatchTranscriber;
  log: ClipLog;
  languages: readonly string[];
  glossary?: readonly string[];
  /** Awaited before each clip: throw to stop, or wait to let others go first. */
  beforeClip?: () => Promise<void>;
  onProgress?: (doneMs: number, totalMs: number) => void;
}

const ATTEMPTS = 3;

/** Transcribes a whole recording, skipping clips already in the log.
 *  Returns the lines in time order, without the mic's echo of a call that
 *  was played through speakers. */
export async function transcribeRecording(o: TranscribeRecordingOptions): Promise<TranscriptLine[]> {
  const done = new Map((await o.log.load()).map((c) => [`${c.partId}:${c.startMs}`, c]));
  const totalMs = o.source.parts.reduce((n, p) => n + p.durationMs, 0);
  const lines: TranscriptLine[] = [];
  let before = 0;
  for (const part of o.source.parts) {
    for await (const clip of clips(o.source.pcm(part), o.transcriber.maxClipMs)) {
      let result = done.get(`${part.id}:${clip.startMs}`);
      if (!result) {
        await o.beforeClip?.();
        const text = clip.silent ? [] : await attempt(o.transcriber, { samples: clip.samples, languages: o.languages, ...(o.glossary?.length && { glossary: o.glossary }) });
        const at = part.startMs + clip.startMs;
        result = {
          partId: part.id,
          startMs: clip.startMs,
          endMs: clip.endMs,
          lines: text.map((l) => ({ ...l, startMs: at + l.startMs, endMs: at + l.endMs, channel: part.channel })),
        };
        await o.log.append(result);
      }
      lines.push(...result.lines);
      o.onProgress?.(Math.min(totalMs, before + clip.endMs), totalMs);
    }
    before += part.durationMs;
  }
  // The log keeps every line; the echo is left out of what is returned.
  return withoutEcho(lines.sort((a, b) => a.startMs - b.startMs));
}

async function attempt(transcriber: BatchTranscriber, clip: BatchClip): Promise<ClipLine[]> {
  for (let n = 1; ; n++) {
    try {
      return await transcriber.transcribe(clip);
    } catch (cause) {
      // A failure with a code (a rejected key, no credit) stays as it is:
      // trying again gives the same.
      if (cause instanceof NotetakerError) throw cause;
      if (n === ATTEMPTS) throw new NotetakerError("TRANSCRIPTION_FAILED", undefined, { cause });
    }
  }
}

// --------------------------------------------------------------------- clips

const WINDOW = (BATCH_SAMPLE_RATE * 30) / 1000;
/** Whisper spends the same time on 1 s as on 30 s, so clips are filled up. */
/** The cut goes into the quietest moment of the clip's last stretch. */
const SEARCH_WINDOWS = Math.floor(8_000 / 30);
/** Pauses are judged over ~150 ms, longer than the gaps inside words. */
const SMOOTH = 2;
/** RMS (0..1) no speech stays under. Low on purpose: faint voices at the
 *  far end of a table must get through. */
const SILENCE_RMS = 0.0008;

export interface Clip {
  startMs: number;
  endMs: number;
  samples: Int16Array;
  silent: boolean;
}

/** Cuts audio into clips of at most `maxMs` (28 s unless given). Every sample
 *  is in exactly one clip, and the same audio always gives the same clips. */
export async function* clips(audio: AsyncIterable<Int16Array>, maxMs = DEFAULT_CLIP_MS): AsyncGenerator<Clip> {
  const max = Math.max(SEARCH_WINDOWS + 2 * SMOOTH + 1, Math.floor(maxMs / 30)) * WINDOW;
  const buffer = new Int16Array(max);
  let filled = 0;
  let start = 0;
  const take = (length: number): Clip => {
    const samples = buffer.slice(0, length);
    buffer.copyWithin(0, length, filled);
    filled -= length;
    const clip = { startMs: ms(start), endMs: ms(start + length), samples, silent: levels(samples).every((l) => l < SILENCE_RMS) };
    start += length;
    return clip;
  };
  for await (const block of audio) {
    let from = 0;
    while (from < block.length) {
      const n = Math.min(block.length - from, max - filled);
      buffer.set(block.subarray(from, from + n), filled);
      filled += n;
      from += n;
      if (filled === max) yield take(quietestCut(buffer));
    }
  }
  if (filled > 0) yield take(filled);
}

function quietestCut(samples: Int16Array): number {
  const level = levels(samples);
  let best = level.length;
  let bestLevel = Infinity;
  for (let i = level.length - 1 - SMOOTH; i >= level.length - SEARCH_WINDOWS; i--) {
    let sum = 0;
    for (let j = i - SMOOTH; j <= i + SMOOTH; j++) sum += level[j]!;
    if (sum < bestLevel) {
      bestLevel = sum;
      best = i;
    }
  }
  return best * WINDOW + WINDOW / 2;
}

function levels(samples: Int16Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < samples.length; i += WINDOW) {
    const end = Math.min(samples.length, i + WINDOW);
    let sum = 0;
    for (let j = i; j < end; j++) sum += samples[j]! * samples[j]!;
    out.push(Math.sqrt(sum / (end - i)) / 32768);
  }
  return out;
}

const ms = (samples: number) => Math.round((samples / BATCH_SAMPLE_RATE) * 1000);
