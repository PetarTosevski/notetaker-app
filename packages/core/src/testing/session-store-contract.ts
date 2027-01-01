/**
 * The behaviour every SessionStore must have (rule A4). The desktop app's
 * file store and the in-memory store both run it.
 */
import { describe, expect, it } from "vitest";
import { SessionProgress, SessionRecord, type Session, type TranscriptSegment } from "@notetaker/protocol";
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
      await store.putRepair({ sessionId: "ses_a", lines: [{ id: "x", text: "first try" }], model: "m", createdAt: 460 });
      await store.putRepair({ sessionId: "ses_a", lines: [{ id: "ses_a_seg_1", text: "Line one" }], model: "m", createdAt: 470 });
      await store.putSession(contractSession("ses_a", 100, { status: "done", endedAt: 500 }));

      const record = SessionRecord.parse(await store.get("ses_a"));
      expect(record.session).toMatchObject({ status: "done", endedAt: 500 });
      expect(record.segments.map((s) => s.seq)).toEqual([0, 1]);
      expect(record.notes?.version).toBe(2);
      expect(record.summary?.overview).toBe("Done.");
      expect(record.speakers).toMatchObject({ expected: 2, turns: [{ speaker: 1 }] });
      // The corrected reading is kept next to the lines, which stay as heard.
      expect(record.repair).toEqual({ sessionId: "ses_a", lines: [{ id: "ses_a_seg_1", text: "Line one" }], model: "m", createdAt: 470 });
      expect(record.segments.map((s) => s.text)).toEqual(["Line 0", "Line 1"]);
    });

    it("replaces a transcript as a whole, without the notes and summary that cite it", async () => {
      const store = await fixture.makeStore();
      await store.putSession(contractSession("ses_r", 100));
      await store.appendSegment(seg("ses_r", 0));
      await store.appendSegment(seg("ses_r", 1));
      await store.putNotes({ sessionId: "ses_r", version: 1, coversThroughSeq: 1, sections: [], createdAt: 200 });
      await store.putSummary({ sessionId: "ses_r", overview: "Old.", sections: [], createdAt: 400 });
      await store.putSpeakers({ sessionId: "ses_r", turns: [{ channel: "mic", startMs: 0, endMs: 900, speaker: 1 }], renames: [], createdAt: 450 });
      await store.putRepair({ sessionId: "ses_r", lines: [{ id: "ses_r_seg_0", text: "Old fix" }], model: "m", createdAt: 460 });
      await store.appendGap("ses_r", { channel: "mic", startMs: 2000, endMs: 9000 });
      expect((await store.get("ses_r"))?.revision).toBeUndefined();

      const next = { ...seg("ses_r", 0), id: "ses_r_t2_seg_0", text: "Better" };
      await store.replaceTranscript(contractSession("ses_r", 100, { sttModel: "large" }), [next]);
      const record = SessionRecord.parse(await store.get("ses_r"));
      expect(record).toMatchObject({ revision: 2, session: { sttModel: "large" }, segments: [next], speakers: { turns: [{ speaker: 1 }] } });
      expect(record.segments).toHaveLength(1);
      expect(record.summary).toBeUndefined();
      expect(record.notes).toBeUndefined();
      expect(record.repair).toBeUndefined();
      // The new transcript was made from the whole recording: nothing is missing in it.
      expect(record.gaps).toBeUndefined();

      // Later writes belong to the new transcript.
      await store.appendSegment(seg("ses_r", 1));
      await store.putSummary({ sessionId: "ses_r", overview: "New.", sections: [], createdAt: 500 });
      expect(await store.get("ses_r")).toMatchObject({ revision: 2, segments: [{ text: "Better" }, { text: "Line 1" }], summary: { overview: "New." } });
      await store.replaceTranscript(contractSession("ses_r", 100), []);
      expect(await store.get("ses_r")).toMatchObject({ revision: 3, segments: [] });
      await expect(store.replaceTranscript(contractSession("ses_none", 1), [])).rejects.toThrow();
    });

    it("keeps the stretches the live transcript missed, in the order they were added", async () => {
      const store = await fixture.makeStore();
      await store.putSession(contractSession("ses_g", 100));
      expect((await store.get("ses_g"))?.gaps).toBeUndefined();
      await store.appendGap("ses_g", { channel: "mic", startMs: 5000, endMs: 65000 });
      await store.appendSegment(seg("ses_g", 0));
      await store.appendGap("ses_g", { channel: "system", startMs: 1000, endMs: 2000 });
      // Other writes leave them alone.
      await store.putSession(contractSession("ses_g", 100, { status: "done", endedAt: 500 }));
      const record = SessionRecord.parse(await store.get("ses_g"));
      expect(record.gaps).toEqual([
        { channel: "mic", startMs: 5000, endMs: 65000 },
        { channel: "system", startMs: 1000, endMs: 2000 },
      ]);
      expect(record.segments).toHaveLength(1);
      await expect(store.appendGap("ses_none", { channel: "mic", startMs: 0, endMs: 1 })).rejects.toThrow();
    });

    it("lists sessions newest first, up to the limit", async () => {
      const store = await fixture.makeStore();
      await store.putSession(contractSession("ses_old", 100));
      await store.putSession(contractSession("ses_new", 300));
      await store.putSession(contractSession("ses_mid", 200));
      expect((await store.list(10)).map((s) => s.id)).toEqual(["ses_new", "ses_mid", "ses_old"]);
      expect((await store.list(1)).map((s) => s.id)).toEqual(["ses_new"]);
    });

    it("says how far each session has come, in the order of the list", async () => {
      const store = await fixture.makeStore();
      await store.putSession(contractSession("ses_new", 300));
      await store.putSession(contractSession("ses_mid", 200));
      await store.appendSegment(seg("ses_mid", 0));
      await store.putSpeakers({
        sessionId: "ses_mid",
        turns: [{ channel: "mic", startMs: 0, endMs: 900, speaker: 1 }, { channel: "mic", startMs: 900, endMs: 1800, speaker: 2 }, { channel: "mic", startMs: 1800, endMs: 2700, speaker: 1 }],
        // Speaker 2 got a name and lost it again; speaker 7 is nobody's.
        renames: [{ speaker: 1, name: "Ana", at: 1 }, { speaker: 2, name: "Boro", at: 2 }, { speaker: 2, name: "", at: 3 }, { speaker: 7, name: "Ghost", at: 4 }],
        createdAt: 450,
      });
      await store.putSession(contractSession("ses_old", 100));
      await store.appendSegment(seg("ses_old", 0));
      await store.putSummary({ sessionId: "ses_old", keynote: "They shipped.", overview: "Done.", sections: [], createdAt: 400 });

      const overview = await store.overview(10);
      expect(overview.map((o) => o.session.id)).toEqual((await store.list(10)).map((s) => s.id));
      expect(overview.map((o) => SessionProgress.parse(o.progress))).toEqual([
        { sessionId: "ses_new", transcribed: false, summarized: false },
        { sessionId: "ses_mid", transcribed: true, people: 2, named: 1, summarized: false },
        { sessionId: "ses_old", transcribed: true, summarized: true, keynote: "They shipped." },
      ]);
      expect((await store.overview(1)).map((o) => o.session.id)).toEqual(["ses_new"]);
      // A new transcript has no summary yet, and an empty one is no transcript.
      await store.replaceTranscript(contractSession("ses_old", 100), []);
      expect((await store.overview(10))[2]?.progress).toEqual({ sessionId: "ses_old", transcribed: false, summarized: false });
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
