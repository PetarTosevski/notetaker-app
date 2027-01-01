import type { SentChange, SentEntry, SessionRecord } from "@notetaker/protocol";
import { speakerNames } from "./speakers.js";

/**
 * Port: what was sent to an app, per session, kept across restarts. The
 * host notes a sending when it is queued and again when the other side has
 * all of it, so the session's page can say what another app has, and that
 * it is out of date after a rename.
 */
export interface SentLog {
  queued(sessionId: string, entry: SentEntry): Promise<void>;
  /** A delivery went through. It ends a sending when it is the sending's
   *  last one; any other key is no news. */
  delivered(sessionId: string, integrationId: string, idempotencyKey: string, at: number): Promise<void>;
}

/** The session as an app gets it in a sending made now. */
export function sentSnapshot(record: SessionRecord, integrationId: string, sentAt: number, lastKey: string): SentEntry {
  const { session, speakers, summary, revision, segments } = record;
  return {
    integrationId,
    sentAt,
    lastKey,
    title: session.title,
    names: speakers ? [...speakerNames(speakers)].sort((a, b) => a[0] - b[0]).map(([speaker, name]) => ({ speaker, name })) : [],
    revision: revision ?? 1,
    ...(summary && { summaryAt: summary.createdAt }),
    lines: segments.length,
  };
}

/** What reads differently now than in what was sent: the other app still
 *  has the old one until the session is sent again. */
export function changedSince(record: SessionRecord, sent: SentEntry): SentChange[] {
  const now = sentSnapshot(record, sent.integrationId, sent.sentAt, sent.lastKey);
  const changed: SentChange[] = [];
  if (now.title !== sent.title) changed.push("title");
  if (JSON.stringify(now.names) !== JSON.stringify(sent.names)) changed.push("names");
  if (now.revision !== sent.revision) changed.push("transcript");
  if (now.summaryAt !== sent.summaryAt) changed.push("summary");
  return changed;
}

/** The newest sending to each app, in the order the apps were first sent to. */
export function latestSent(entries: readonly SentEntry[]): SentEntry[] {
  const latest = new Map<string, SentEntry>();
  for (const e of entries) {
    const known = latest.get(e.integrationId);
    if (!known || e.sentAt >= known.sentAt) latest.set(e.integrationId, e);
  }
  return [...latest.values()];
}
