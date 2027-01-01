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

/** How far the recording reaches on the session's timeline: the end of its
 *  last part, or the session's own length when the parts don't say. */
export function recordedMs(session: Pick<Session, "startedAt" | "createdAt" | "endedAt">, parts: readonly RecordingPart[]): number {
  const start = session.startedAt ?? session.createdAt;
  const ends = parts.filter((p) => p.status === "ready" && p.durationMs !== undefined).map((p) => p.startedAt - start + (p.durationMs ?? 0));
  if (ends.length > 0) return Math.max(0, ...ends);
  return session.endedAt !== undefined ? Math.max(0, session.endedAt - start) : 0;
}

// ------------------------------------------------------- who spoke when

interface Turn {
  channel: Channel;
  startMs: number;
  endMs: number;
  speaker: number;
}

/** Who is heard on a channel at a moment of the session. */
export function speakerAt(turns: readonly Turn[], channel: Channel, ms: number): number | undefined {
  return turns.find((t) => t.channel === channel && t.startMs <= ms && ms < t.endMs)?.speaker;
}

interface StripMark {
  x: number;
  width: number;
  speaker: number;
}

/** One channel's turns as stretches of a strip `width` wide. Turns of one
 *  speaker that nearly touch are joined, so a long session stays light. */
export function stripMarks(turns: readonly Turn[], channel: Channel, totalMs: number, width = 1000): StripMark[] {
  if (totalMs <= 0) return [];
  const at = (ms: number) => (Math.min(Math.max(ms, 0), totalMs) / totalMs) * width;
  const marks: StripMark[] = [];
  for (const t of turns) {
    if (t.channel !== channel || t.endMs <= t.startMs) continue;
    const x = at(t.startMs);
    const end = at(t.endMs);
    const last = marks.at(-1);
    if (last?.speaker === t.speaker && x - (last.x + last.width) < 1) last.width = Math.max(last.width, end - last.x);
    else marks.push({ x, width: Math.max(end - x, 1), speaker: t.speaker });
  }
  return marks;
}

const SPEEDS = [1, 1.25, 1.5, 2, 0.75] as const;
/** The speed after this one; after the last comes the first. */
export function nextSpeed(rate: number): number {
  return SPEEDS[(SPEEDS.indexOf(rate as (typeof SPEEDS)[number]) + 1) % SPEEDS.length] ?? 1;
}
export function speedLabel(rate: number): string {
  return `${Number.isInteger(rate * 10) ? rate.toFixed(1) : String(rate)}x`;
}
