import { join } from "node:path";
import { changedSince, latestSent, type SentLog } from "@notetaker/core";
import { SessionSentFile, type SentEntry, type SentView, type SessionRecord } from "@notetaker/protocol";
import { jsonFile } from "./json-file.js";
import { sessionDir, type SessionsRoot } from "./sessions-folder.js";

/** Kept per session: older sendings than this are dropped. */
const KEEP = 50;

/**
 * sent.json in a session's folder: what was sent of it to which app, and
 * when the app had it. It lives with the session, so it goes when the
 * session is deleted. Changes run one at a time.
 */
export class SentBook implements SentLog {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly root: SessionsRoot,
    private readonly warn: (message: string) => void,
  ) {}

  async list(sessionId: string): Promise<SentEntry[]> {
    return (await this.file(sessionId).load())?.sent ?? [];
  }

  queued(sessionId: string, entry: SentEntry): Promise<void> {
    return this.serial(async () => {
      const file = this.file(sessionId);
      const sent = (await file.load())?.sent ?? [];
      await file.save({ schemaVersion: 1, sent: [...sent, entry].slice(-KEEP) });
    });
  }

  delivered(sessionId: string, integrationId: string, idempotencyKey: string, at: number): Promise<void> {
    return this.serial(async () => {
      const file = this.file(sessionId);
      // Nothing noted for this session (it went out live): nothing to end.
      const sent = (await file.load())?.sent;
      const entry = sent?.find((e) => e.integrationId === integrationId && e.lastKey === idempotencyKey && e.deliveredAt === undefined);
      if (!sent || !entry) return;
      await file.save({ schemaVersion: 1, sent: sent.map((e) => (e === entry ? { ...e, deliveredAt: at } : e)) });
    });
  }

  private file(sessionId: string) {
    return jsonFile(join(sessionDir(this.root, sessionId), "sent.json"), SessionSentFile, this.warn);
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op, op);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/**
 * The newest sending to each app as the Share tab shows it. A sending that
 * never arrived and has nothing left in the outbox was given up (or its
 * failed rows were cleared away): it did not arrive.
 */
export function sentViews(record: SessionRecord, entries: readonly SentEntry[], waiting: readonly { integrationId: string; sessionId: string; status: "waiting" | "retrying" | "failed" }[]): SentView[] {
  return latestSent(entries).map((e) => {
    const rows = waiting.filter((w) => w.sessionId === record.session.id && w.integrationId === e.integrationId);
    const state = e.deliveredAt !== undefined ? "arrived" : rows.some((w) => w.status !== "failed") ? "sending" : "failed";
    return { integrationId: e.integrationId, sentAt: e.sentAt, title: e.title, state, changed: changedSince(record, e) };
  });
}
