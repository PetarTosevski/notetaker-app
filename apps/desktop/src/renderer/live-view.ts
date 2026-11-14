import { channelName } from "@notetaker/core";
import type { Session, TranscriptSegment } from "@notetaker/protocol";

/** Time since the session started: until now while it runs, until it
 *  ended afterwards. Undefined before it starts. */
export function elapsedMs(session: Pick<Session, "startedAt" | "endedAt"> | undefined, now: number): number | undefined {
  if (session?.startedAt === undefined) return undefined;
  return Math.max(0, (session.endedAt ?? now) - session.startedAt);
}

/** Within this many px of the end counts as "at the end": new lines keep
 *  the view pinned there. */
export const FOLLOW_SLACK_PX = 48;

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
