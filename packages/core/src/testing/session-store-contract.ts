/**
 * The behaviour every SessionStore must have (rule A4). The desktop app's
 * file store and the in-memory store both run it.
 */
import { describe, expect, it } from "vitest";
import { SessionRecord, type Session, type TranscriptSegment } from "@notetaker/protocol";
import type { SessionStore } from "../session-store.js";

export interface SessionStoreContractFixture {
  /** A fresh, empty store. May be called again to reopen the same storage
   *  (pass `reopen: true`) to check that data survives a restart. */
  makeStore(opts?: { reopen: boolean }): SessionStore | Promise<SessionStore>;
}

export const contractSession = (id: string, createdAt: number, extra: Partial<Session> = {}): Session => ({
  id,
  title: `Session ${id}`,
  profile: "meeting",
  status: "recording",
  channels: ["mic"],
  sttEngine: "fake",
  languages: [],
  createdAt,
  ...extra,
});

const seg = (sessionId: string, seq: number): TranscriptSegment => ({
  id: `${sessionId}_seg_${seq}`,
  sessionId,
  seq,
  channel: "mic",
  text: `Line ${seq}`,
  startMs: seq * 1000,
  endMs: seq * 1000 + 900,
});

export function describeSessionStoreContract(name: string, fixture: SessionStoreContractFixture): void {
  describe(`SessionStore contract: ${name}`, () => {
    it("stores a session with its segments, notes and summary, valid per the protocol", async () => {
      const store = await fixture.makeStore();
      await store.putSession(contractSession("ses_a", 100));
      await store.appendSegment(seg("ses_a", 0));
      await store.appendSegment(seg("ses_a", 1));
      await store.putNotes({ sessionId: "ses_a", version: 1, coversThroughSeq: 1, sections: [], createdAt: 200 });
      await store.putNotes({ sessionId: "ses_a", version: 2, coversThroughSeq: 1, sections: [], createdAt: 300 });
      await store.putSummary({ sessionId: "ses_a", overview: "Done.", sections: [], createdAt: 400 });
      await store.putSpeakers({ sessionId: "ses_a", expected: 2, turns: [{ channel: "mic", startMs: 0, endMs: 900, speaker: 1 }], renames: [], createdAt: 450 });
      await store.putSession(contractSession("ses_a", 100, { status: "done", endedAt: 500 }));

      const record = SessionRecord.parse(await store.get("ses_a"));
      expect(record.session).toMatchObject({ status: "done", endedAt: 500 });
      expect(record.segments.map((s) => s.seq)).toEqual([0, 1]);
      expect(record.notes?.version).toBe(2);
      expect(record.summary?.overview).toBe("Done.");
      expect(record.speakers).toMatchObject({ expected: 2, turns: [{ speaker: 1 }] });
    });

    it("lists sessions newest first, up to the limit", async () => {
      const store = await fixture.makeStore();
      await store.putSession(contractSession("ses_old", 100));
      await store.putSession(contractSession("ses_new", 300));
      await store.putSession(contractSession("ses_mid", 200));
      expect((await store.list(10)).map((s) => s.id)).toEqual(["ses_new", "ses_mid", "ses_old"]);
      expect((await store.list(1)).map((s) => s.id)).toEqual(["ses_new"]);
    });

    it("returns undefined for an unknown session", async () => {
      const store = await fixture.makeStore();
      expect(await store.get("ses_nope")).toBeUndefined();
    });

    it("does not share mutable state with callers", async () => {
      const store = await fixture.makeStore();
      const session = contractSession("ses_x", 1);
      await store.putSession(session);
      session.title = "changed";
      const record = await store.get("ses_x");
      if (record) record.segments.push(seg("ses_x", 0));
      expect((await store.get("ses_x"))?.session.title).toBe("Session ses_x");
      expect((await store.get("ses_x"))?.segments).toEqual([]);
    });
  });
}
