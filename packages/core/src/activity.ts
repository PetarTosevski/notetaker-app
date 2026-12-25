import type { Trim } from "@notetaker/protocol";
import { BATCH_SAMPLE_RATE, type RecordingSource } from "./recording-transcription.js";

/** How loud the louder moments of one minute are, in dB of full scale. */
export interface MinuteLevel {
  startMs: number;
  endMs: number;
  db: number;
}

const WINDOW = (BATCH_SAMPLE_RATE * 30) / 1000;
const MINUTE = BATCH_SAMPLE_RATE * 60;
/** The level reached 5 % of the time: people talking, not one slammed door. */
const LOUD_SHARE = 0.95;

/** Measures a recording minute by minute. */
export async function minuteLevels(source: RecordingSource): Promise<MinuteLevel[]> {
  const out: MinuteLevel[] = [];
  for (const part of source.parts) {
    let levels: number[] = [];
    let start = 0;
    let at = 0;
    let sum = 0;
    let filled = 0;
    const close = () => {
      if (levels.length === 0) return;
      levels.sort((a, b) => a - b);
      out.push({ startMs: part.startMs + ms(start), endMs: part.startMs + ms(at), db: levels[Math.floor(LOUD_SHARE * (levels.length - 1))]! });
      levels = [];
      start = at;
    };
    for await (const block of source.pcm(part)) {
      for (const s of block) {
        sum += s * s;
        at++;
        if (++filled === WINDOW) {
          levels.push(10 * Math.log10(sum / WINDOW / 32768 ** 2 + 1e-10));
          sum = 0;
          filled = 0;
        }
        if (at - start === MINUTE) close();
      }
    }
    close();
  }
  return out;
}

const ms = (samples: number) => Math.round((samples / BATCH_SAMPLE_RATE) * 1000);

/** This much quieter than usual: not the people around the table any more. */
const QUIETER_DB = 8;
/** The session goes on while this many of so many minutes in a row are lively. */
const LIVELY = 3;
const OF = 5;
/** Kept around the session, so no greeting or goodbye is lost. */
const MARGIN_MS = 60_000;
/** Cutting less than this isn't worth a question. */
const WORTH_MS = 5 * 60_000;

/** Where a session really starts and ends, or undefined when (nearly) all
 *  of it is lively. Breaks in the middle stay: only the ends are cut. */
export function suggestTrim(levels: readonly MinuteLevel[]): Trim | undefined {
  if (levels.length < OF) return undefined;
  const sorted = levels.map((l) => l.db).sort((a, b) => a - b);
  // The usual level is that of the livelier half: a long quiet night must
  // not become the normal case.
  const usual = sorted[Math.floor(sorted.length * 0.75)]!;
  const lively = levels.map((l) => l.db >= usual - QUIETER_DB);
  const runs = levels.map((_, i) => lively.slice(i, i + OF).filter(Boolean).length >= LIVELY);
  const firstRun = runs.indexOf(true);
  const lastRun = runs.lastIndexOf(true);
  if (firstRun < 0) return undefined;
  const first = lively.indexOf(true, firstRun);
  const last = lively.lastIndexOf(true, lastRun + OF - 1);

  const from = levels[0]!.startMs;
  const to = levels.at(-1)!.endMs;
  const startMs = Math.max(from, levels[first]!.startMs - MARGIN_MS);
  const endMs = Math.min(to, levels[last]!.endMs + MARGIN_MS);
  const cut = levels.filter((l) => l.endMs <= startMs || l.startMs >= endMs).reduce((n, l) => n + l.endMs - l.startMs, 0);
  return cut >= WORTH_MS ? { startMs: startMs === from ? 0 : startMs, endMs } : undefined;
}
