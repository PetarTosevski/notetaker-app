import { channelName } from "@notetaker/core";
import type { Session, TranscriptGap, TranscriptSegment } from "@notetaker/protocol";

/** Time since the session started: until now while it runs, until it
 *  ended afterwards. Undefined before it starts. */
export function elapsedMs(session: Pick<Session, "startedAt" | "endedAt"> | undefined, now: number): number | undefined {
  if (session?.startedAt === undefined) return undefined;
  return Math.max(0, (session.endedAt ?? now) - session.startedAt);
}

/** Below this peak (0..1) nothing useful reaches the recording. */
export const SILENCE_PEAK = 0.003;
/** How long it may stay silent before the user is told. */
export const SILENCE_WARN_MS = 15_000;

/** Meter width for a peak (0..1): decibels, because speech across a table is
 *  a few percent of full scale and would hardly move a linear bar. */
export function levelPercent(peak: number): number {
  if (peak <= 0) return 0;
  const db = 20 * Math.log10(peak);
  return Math.round(Math.min(1, Math.max(0, (db + 60) / 60)) * 100);
}

/** Within this many px of the end counts as "at the end": new lines keep
 *  the view pinned there. */
const FOLLOW_SLACK_PX = 48;

export function isAtEnd(el: { scrollTop: number; clientHeight: number; scrollHeight: number }): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
}

/**
 * Whether the transcript follows new lines. Scrolling away from the end
 * stops following and remembers how many lines there were, so the UI can
 * say how many arrived since; returning to the end follows again.
 */
export interface Follow {
  following: boolean;
  /** Final lines when following stopped. */
  seenLines: number;
}

export const FOLLOWING: Follow = { following: true, seenLines: 0 };

export function onScrolled(follow: Follow, atEnd: boolean, lines: number): Follow {
  if (atEnd) return follow.following ? follow : FOLLOWING;
  return follow.following ? { following: false, seenLines: lines } : follow;
}

export function newLinesSince(follow: Follow, lines: number): number {
  return follow.following ? 0 : Math.max(0, lines - follow.seenLines);
}

/** Segment id → its start offset, for the timestamps next to notes. */
export function segmentStarts(segments: readonly TranscriptSegment[]): ReadonlyMap<string, number> {
  return new Map(segments.map((s) => [s.id, s.startMs]));
}

/** How a channel is labelled in the transcript. */
export function channelLabel(channel: TranscriptSegment["channel"]): { label: string; className: string } {
  const label = channelName(channel);
  return { label, className: label.toLowerCase() };
}

/**
 * Where the stretches without live text belong among the lines: each before
 * the first line of its channel that starts after it began (lines come in
 * the order they were heard, so that is where the text went on), or at the
 * end when no such line came.
 */
export function placeGaps(segments: readonly Pick<TranscriptSegment, "id" | "channel" | "startMs">[], gaps: readonly TranscriptGap[]): { before: ReadonlyMap<string, TranscriptGap[]>; atEnd: TranscriptGap[] } {
  const before = new Map<string, TranscriptGap[]>();
  const atEnd: TranscriptGap[] = [];
  for (const gap of gaps) {
    const next = segments.find((s) => s.channel === gap.channel && s.startMs >= gap.startMs);
    if (!next) atEnd.push(gap);
    else before.set(next.id, [...(before.get(next.id) ?? []), gap]);
  }
  return { before, atEnd };
}
