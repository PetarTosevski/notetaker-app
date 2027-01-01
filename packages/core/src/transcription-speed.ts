import type { TranscriptionSpeedFile } from "@notetaker/protocol";

/** Less audio than this says too little about the speed to keep. */
export const SPEED_MIN_AUDIO_MS = 60_000;
/** What earlier runs count for next to a new one: the laptop's load, the
 *  model's build and a service's queue all change. */
const EARLIER = 0.5;

/** One transcription: how much audio, and how long the work took. */
export interface SpeedRun {
  engine: string;
  model: string;
  audioMs: number;
  workMs: number;
}

/** The file with one more run counted in; unchanged when the run is too
 *  short to say anything. `now` comes from the caller's clock. */
export function addSpeedRun(file: TranscriptionSpeedFile | undefined, run: SpeedRun, now: number): TranscriptionSpeedFile {
  const speeds = file?.speeds ?? [];
  if (run.audioMs < SPEED_MIN_AUDIO_MS || run.workMs <= 0) return { schemaVersion: 1, speeds };
  const same = (s: { engine: string; model: string }) => s.engine === run.engine && s.model === run.model;
  const before = speeds.find(same);
  const entry = {
    engine: run.engine,
    model: run.model,
    audioMs: (before?.audioMs ?? 0) * EARLIER + run.audioMs,
    workMs: (before?.workMs ?? 0) * EARLIER + run.workMs,
    measuredAt: now,
  };
  // Newest first; the oldest fall off a full file.
  return { schemaVersion: 1, speeds: [entry, ...speeds.filter((s) => !same(s))].slice(0, 64) };
}

/** Time of work per time of audio, as measured on this computer; undefined
 *  when this way and model never ran here. */
export function speedOf(file: TranscriptionSpeedFile | undefined, engine: string, model: string): number | undefined {
  const found = file?.speeds.find((s) => s.engine === engine && s.model === model);
  return found && found.workMs / found.audioMs;
}
