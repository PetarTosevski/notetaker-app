import type { Channel, RecordingPart, Session } from "@notetaker/protocol";

export interface PlayPosition {
  part: RecordingPart;
  /** Seconds into the part's file. */
  seconds: number;
}

/** Whisper's times can be a little late: start just before the line. */
const LEAD_MS = 500;

/** Where a moment of the session is in its recording: the part of that
 *  channel that covers it, or the start of the next one after a pause. */
export function positionAt(session: Pick<Session, "startedAt" | "createdAt">, parts: readonly RecordingPart[], channel: Channel, ms: number): PlayPosition | undefined {
  const at = (session.startedAt ?? session.createdAt) + ms;
  const usable = parts.filter((p) => p.channel === channel && p.status === "ready").sort((a, b) => a.startedAt - b.startedAt);
  for (const part of usable) {
    const offset = at - part.startedAt;
    if (offset < (part.durationMs ?? 0)) return { part, seconds: Math.max(0, offset - LEAD_MS) / 1000 };
  }
  return undefined;
}

/** The session time that is heard at a position in a part. */
export function sessionTime(session: Pick<Session, "startedAt" | "createdAt">, position: PlayPosition): number {
  return position.part.startedAt - (session.startedAt ?? session.createdAt) + Math.round(position.seconds * 1000);
}

/** The part that follows on the same channel. */
export function nextPart(parts: readonly RecordingPart[], current: RecordingPart): RecordingPart | undefined {
  return parts
    .filter((p) => p.channel === current.channel && p.status === "ready" && p.startedAt > current.startedAt)
    .sort((a, b) => a.startedAt - b.startedAt)[0];
}

/** The last line of that channel that started by `ms` (lines are in time order). */
export function lineAt<L extends { channel: Channel; startMs: number }>(lines: readonly L[], channel: Channel, ms: number): L | undefined {
  let found: L | undefined;
  for (const line of lines) {
    if (line.startMs > ms) break;
    if (line.channel === channel) found = line;
  }
  return found;
}
