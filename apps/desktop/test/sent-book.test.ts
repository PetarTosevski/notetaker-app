import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sentSnapshot } from "@notetaker/core";
import { SessionSentFile, type SessionRecord } from "@notetaker/protocol";
import { SentBook, sentViews } from "../src/main/sent-book.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sent-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const record: SessionRecord = {
  session: { id: "ses_1", title: "Session 12", profile: "ttrpg-session", status: "done", channels: ["mic"], sttEngine: "fake", languages: [], createdAt: 1 },
  segments: [{ id: "seg_0", sessionId: "ses_1", seq: 0, channel: "mic", text: "Hi", startMs: 0, endMs: 500 }],
};
const entry = (sentAt: number, integrationId = "dualityheart") => sentSnapshot(record, integrationId, sentAt, `ses_1:${sentAt}:end`);

describe("SentBook", () => {
  it("keeps every sending with the session, versioned, and marks the one whose last delivery arrived", async () => {
    const warned: string[] = [];
    const book = new SentBook(root, (m) => warned.push(m));
    expect(await book.list("ses_1")).toEqual([]);
    await book.queued("ses_1", entry(10));
    await book.queued("ses_1", entry(20));
    // Not the last delivery of any sending, another app, another session: no news.
    await book.delivered("ses_1", "dualityheart", "ses_1:20:summary", 25);
    await book.delivered("ses_1", "other", "ses_1:20:end", 25);
    await book.delivered("ses_2", "dualityheart", "ses_1:20:end", 25);
    expect((await book.list("ses_1")).map((e) => e.deliveredAt)).toEqual([undefined, undefined]);
    await book.delivered("ses_1", "dualityheart", "ses_1:20:end", 30);
    // A repeated delivery keeps the first time.
    await book.delivered("ses_1", "dualityheart", "ses_1:20:end", 99);
    expect((await book.list("ses_1")).map((e) => [e.sentAt, e.deliveredAt])).toEqual([
      [10, undefined],
      [20, 30],
    ]);
    const stored = SessionSentFile.parse(JSON.parse(await readFile(join(root, "ses_1", "sent.json"), "utf8")));
    expect(stored).toMatchObject({ schemaVersion: 1, sent: [{ sentAt: 10 }, { sentAt: 20, deliveredAt: 30 }] });
    expect(warned).toEqual([]);
  });

  it("makes no file for a session nothing was sent of", async () => {
    const book = new SentBook(root, () => undefined);
    await book.delivered("ses_9", "dualityheart", "ses_9:end", 5);
    await expect(readFile(join(root, "ses_9", "sent.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the newest fifty, and writes one change at a time", async () => {
    const book = new SentBook(root, () => undefined);
    await Promise.all(Array.from({ length: 55 }, (_, i) => book.queued("ses_1", entry(i + 1))));
    const sent = await book.list("ses_1");
    expect(sent).toHaveLength(50);
    expect(sent.map((e) => e.sentAt)).toEqual(Array.from({ length: 50 }, (_, i) => i + 6));
  });

  it("reads a file it does not understand as nothing sent, with a warning", async () => {
    const warned: string[] = [];
    await mkdir(join(root, "ses_1"), { recursive: true });
    await writeFile(join(root, "ses_1", "sent.json"), JSON.stringify({ schemaVersion: 7, sent: [] }));
    expect(await new SentBook(root, (m) => warned.push(m)).list("ses_1")).toEqual([]);
    expect(warned).toHaveLength(1);
  });
});

describe("sentViews", () => {
  const waiting = (status: "waiting" | "retrying" | "failed", integrationId = "dualityheart", sessionId = "ses_1") => ({ integrationId, sessionId, status });

  it("says arrived, on its way or failed for the newest sending to each app", () => {
    const arrived = { ...entry(10), deliveredAt: 12 };
    expect(sentViews(record, [arrived], [])).toEqual([{ integrationId: "dualityheart", sentAt: 10, title: "Session 12", state: "arrived", changed: [] }]);
    expect(sentViews(record, [arrived, entry(20)], [waiting("retrying")])).toMatchObject([{ sentAt: 20, state: "sending" }]);
    expect(sentViews(record, [entry(20)], [waiting("failed")])).toMatchObject([{ state: "failed" }]);
    // Nothing left in the outbox and never arrived: it was given up.
    expect(sentViews(record, [entry(20)], [])).toMatchObject([{ state: "failed" }]);
    // Other sessions' and other apps' deliveries say nothing about this one.
    expect(sentViews(record, [entry(20)], [waiting("waiting", "other"), waiting("waiting", "dualityheart", "ses_2")])).toMatchObject([{ state: "failed" }]);
    expect(sentViews(record, [entry(20), entry(21, "other")], [waiting("waiting", "other")]).map((v) => [v.integrationId, v.state])).toEqual([
      ["dualityheart", "failed"],
      ["other", "sending"],
    ]);
  });

  it("says what changed here since it was sent", () => {
    const renamed = { ...record, session: { ...record.session, title: "The heist" } };
    expect(sentViews(renamed, [{ ...entry(10), deliveredAt: 12 }], [])).toMatchObject([{ title: "Session 12", changed: ["title"] }]);
  });
});
