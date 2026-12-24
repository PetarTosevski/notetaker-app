import { readFile } from "node:fs/promises";
import { BATCH_SAMPLE_RATE, type RecordingSource } from "@notetaker/core";
import type { RecordingPart, Session } from "@notetaker/protocol";
import { sliceWebm } from "./webm.js";

const SLICE_MS = 120_000;

/** The parts that can be processed; none while any is still being written. */
export function completeParts(parts: RecordingPart[] | undefined): RecordingPart[] {
  if (!parts || parts.some((p) => p.status === "open")) return [];
  return parts.filter((p) => p.status === "ready");
}

/** A stored recording as audio on the session's timeline. */
export function recordingSource(session: Session, parts: readonly RecordingPart[], path: (part: RecordingPart) => string, decode: (webm: Buffer) => Promise<Int16Array>): RecordingSource {
  const byId = new Map(parts.map((p) => [p.id, p]));
  const start = session.startedAt ?? session.createdAt;
  return {
    parts: parts.map((p) => ({ id: p.id, channel: p.channel, startMs: Math.max(0, p.startedAt - start), durationMs: p.durationMs ?? 0 })),
    pcm: (part) => pcm(path(byId.get(part.id)!), decode),
  };
}

/** Each slice is placed at its own time, so rounding in the decoder can't
 *  add up over hours. */
async function* pcm(path: string, decode: (webm: Buffer) => Promise<Int16Array>): AsyncGenerator<Int16Array> {
  const slices = sliceWebm(await readFile(path), SLICE_MS);
  let at = 0;
  for (const [i, slice] of slices.entries()) {
    const samples = await decode(slice.bytes);
    const next = slices[i + 1];
    const wanted = next ? Math.max(0, toSamples(next.startMs) - at) : samples.length;
    yield samples.subarray(0, wanted);
    if (wanted > samples.length) yield new Int16Array(wanted - samples.length);
    at += wanted;
  }
}

const toSamples = (ms: number) => Math.round((ms * BATCH_SAMPLE_RATE) / 1000);
