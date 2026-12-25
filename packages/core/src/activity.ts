import type { TrimOption } from "@notetaker/protocol";
import { BATCH_SAMPLE_RATE } from "./recording-transcription.js";

/** How loud the louder moments of one minute are, in dB of full scale. */
export interface MinuteLevel {
  startMs: number;
  endMs: number;
  db: number;
}

const WINDOW = (BATCH_SAMPLE_RATE * 30) / 1000;
const MINUTE_MS = 60_000;
/** The level reached 5 % of the time: people talking, not one slammed door. */
const LOUD_SHARE = 0.95;

/** Measures one part minute by minute, from samples of its audio (a few
 *  seconds a minute are enough). Times are on the session's timeline. */
export async function minuteLevels(part: { startMs: number; durationMs: number }, audio: AsyncIterable<{ offsetMs: number; samples: Int16Array }>): Promise<MinuteLevel[]> {
  const minutes = new Map<number, number[]>();
  for await (const { offsetMs, samples } of audio) {
    const minute = Math.floor(offsetMs / MINUTE_MS);
    const levels = minutes.get(minute) ?? [];
    minutes.set(minute, levels);
    for (let i = 0; i + WINDOW <= samples.length; i += WINDOW) {
      let sum = 0;
      for (let j = i; j < i + WINDOW; j++) sum += samples[j]! * samples[j]!;
      levels.push(10 * Math.log10(sum / WINDOW / 32768 ** 2 + 1e-10));
    }
  }
  return [...minutes]
    .filter(([, levels]) => levels.length > 0)
    .sort((a, b) => a[0] - b[0])
    .map(([minute, levels]) => {
      levels.sort((a, b) => a - b);
      return {
        startMs: part.startMs + minute * MINUTE_MS,
        endMs: part.startMs + Math.min(part.durationMs, (minute + 1) * MINUTE_MS),
        db: levels[Math.floor(LOUD_SHARE * (levels.length - 1))]!,
      };
    });
}

/** This much quieter than usual: not the people around the table any more. */
const QUIETER_DB = 8;
/** The session goes on while this many of so many minutes in a row are lively. */
const LIVELY = 3;
const OF = 5;
/** Kept around the session, so no greeting or goodbye is lost. */
const MARGIN_MS = 60_000;
/** Cutting less than this isn't worth a question. */
const WORTH_MS = 5 * 60_000;

/** Nobody talking for this long is a break worth offering a cut at. */
const BREAK_MS = 20 * 60_000;
/** After this long the session was over, whatever comes later. */
const OVER_MS = 3 * 3_600_000;

/** The minutes that belong to people talking together: lively ones with
 *  other lively ones around them. */
function talking(levels: readonly MinuteLevel[]): number[] {
  if (levels.length < OF) return [];
  const sorted = levels.map((l) => l.db).sort((a, b) => a - b);
  // The usual level is that of the livelier half: a long quiet night must
  // not become the normal case.
  const usual = sorted[Math.floor(sorted.length * 0.75)]!;
  const lively = levels.map((l) => l.db >= usual - QUIETER_DB);
  const talk = new Set<number>();
  for (let i = 0; i + OF <= levels.length; i++) {
    const near = [...Array(OF).keys()].map((k) => i + k).filter((k) => lively[k]);
    if (near.length >= LIVELY) for (const k of near) talk.add(k);
  }
  return [...talk].sort((a, b) => a - b);
}

/**
 * The ways to cut a recording, from the shortest to all of it: at the start
 * of every long break, where the talking ends for good, and not at all.
 * Recommended is where people stopped for hours, else where they stopped
 * for good; a shorter break is offered but not recommended.
 */
export function trimOptions(levels: readonly MinuteLevel[]): TrimOption[] {
  const audio = (from: number, to: number) => levels.reduce((n, l) => n + Math.max(0, Math.min(to, l.endMs) - Math.max(from, l.startMs)), 0);
  const whole: TrimOption = { trim: null, audioMs: audio(0, Infinity), recommended: false };
  const talk = talking(levels);
  if (talk.length === 0) return [{ ...whole, recommended: true }];

  const end = levels.at(-1)!.endMs;
  const lead = Math.max(0, levels[talk[0]!]!.startMs - MARGIN_MS);
  const startMs = audio(0, lead) >= WORTH_MS ? lead : 0;
  const options: TrimOption[] = [];
  for (const [n, i] of talk.entries()) {
    const stops = levels[i]!.endMs;
    const next = talk[n + 1];
    const quietMs = (next === undefined ? end : levels[next]!.startMs) - stops;
    const endMs = Math.min(end, stops + MARGIN_MS);
    const cut = { trim: { startMs, endMs }, quietMs, audioMs: audio(startMs, endMs), recommended: false };
    if (next !== undefined ? quietMs >= BREAK_MS : quietMs >= WORTH_MS || startMs > 0) options.push(cut);
  }
  options.push(whole);
  const over = options.find((o) => (o.quietMs ?? 0) >= OVER_MS);
  const last = levels[talk.at(-1)!]!.endMs;
  const forGood = options.find((o) => o.trim !== null && o.trim.endMs >= last);
  (over ?? forGood ?? whole).recommended = true;
  return options;
}
