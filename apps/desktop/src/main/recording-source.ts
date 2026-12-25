import { readFile } from "node:fs/promises";
import { BATCH_SAMPLE_RATE, type RecordingSource } from "@notetaker/core";
import type { RecordingPart, Session, Trim } from "@notetaker/protocol";
import { sliceWebm } from "./webm.js";

const SLICE_MS = 120_000;

/** The parts that can be processed; none while any is still being written. */
export function completeParts(parts: RecordingPart[] | undefined): RecordingPart[] {
  if (!parts || parts.some((p) => p.status === "open")) return [];
  return parts.filter((p) => p.status === "ready");
}

/** A stored recording as audio on the session's timeline: all of it, or
 *  only the trimmed stretch. */
export function recordingSource(
  session: Pick<Session, "startedAt" | "createdAt">,
  parts: readonly RecordingPart[],
  path: (part: RecordingPart) => string,
  decode: (webm: Buffer) => Promise<Int16Array>,
  trim?: Trim,
): RecordingSource {
  const start = session.startedAt ?? session.createdAt;
  const skip = new Map<string, number>();
  const used = parts.flatMap((p) => {
    const at = Math.max(0, p.startedAt - start);
    const from = Math.max(0, (trim?.startMs ?? 0) - at);
    const to = Math.min(p.durationMs ?? 0, (trim?.endMs ?? Infinity) - at);
    if (to <= from) return [];
    skip.set(p.id, from);
    return [{ id: p.id, channel: p.channel, startMs: at + from, durationMs: to - from }];
  });
  const byId = new Map(parts.map((p) => [p.id, p]));
  return {
    parts: used,
    // Untrimmed: whatever the file holds, a little more or less than it says.
    pcm: (part) => pcm(path(byId.get(part.id)!), decode, skip.get(part.id)!, trim ? part.durationMs : Infinity),
  };
}

/** Each slice is placed at its own time, so rounding in the decoder can't
 *  add up over hours. */
async function* pcm(path: string, decode: (webm: Buffer) => Promise<Int16Array>, skipMs: number, lengthMs: number): AsyncGenerator<Int16Array> {
  const slices = sliceWebm(await readFile(path), SLICE_MS);
  const from = toSamples(skipMs);
  const to = from + toSamples(lengthMs);
  let at = 0;
  for (const [i, slice] of slices.entries()) {
    const following = slices[i + 1];
    if (at >= to) return;
    // Nothing of this slice is wanted: don't decode it.
    if (following && toSamples(following.startMs) <= from) {
      at = toSamples(following.startMs);
      continue;
    }
    const samples = await decode(slice.bytes);
    const wanted = following ? Math.max(0, toSamples(following.startMs) - at) : samples.length;
    const first = Math.max(0, from - at);
    const last = Math.min(wanted, to - at);
    yield samples.subarray(first, Math.min(last, samples.length));
    const missing = last - Math.max(first, samples.length);
    if (missing > 0) yield new Int16Array(missing);
    at += wanted;
  }
}

const toSamples = (ms: number) => Math.round((ms * BATCH_SAMPLE_RATE) / 1000);
