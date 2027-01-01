import { describe, expect, it } from "vitest";
import type { NotetakerEvent } from "@notetaker/protocol";
import {
  FakeSttEngine,
  FakeSummarizer,
  InMemorySessionStore,
  ManualClock,
  meetingProfile,
  RecordingSession,
  SequentialIds,
  SessionNotes,
  SessionRecorder,
  type SessionStore,
} from "../src/index.js";
import { contractSession, describeSessionStoreContract, silence } from "../src/testing/index.js";

describeSessionStoreContract("in-memory", { makeStore: () => new InMemorySessionStore() });

describe("SessionRecorder", () => {
  it("stores a whole session from its events, including notes and summary", async () => {
    const clock = new ManualClock(1_000);
    const store = new InMemorySessionStore();
    const session = new RecordingSession(
      { title: "Planning", profile: "meeting", channels: ["mic"] },
      { engine: new FakeSttEngine([{ text: "Ship it.", startMs: 100, endMs: 900 }, { text: "Agreed.", startMs: 1000, endMs: 1800 }]), clock, ids: new SequentialIds() },
    );
    const events: NotetakerEvent[] = [];
    const emit = (e: NotetakerEvent) => {
      events.push(e);
      recorder.handle(e);
    };
    const recorder = new SessionRecorder({ store, clock, emit });
    const notes = new SessionNotes(session.id, session.transcript, { summarizer: new FakeSummarizer(), profile: meetingProfile, clock, emit });
    session.subscribe((e) => {
      emit(e);
      notes.handle(e);
    });

    await session.start();
    session.pause();
    recorder.snapshot(session.snapshot());
    session.resume();
    for (const f of silence(2000)) session.pushAudio(f);
    await session.stop();
    await notes.idle();
    await recorder.flushed();

    const record = await store.get(session.id);
    expect(record?.session.status).toBe("done");
    expect(record?.segments.map((s) => s.text)).toEqual(["Ship it.", "Agreed."]);
    expect(record?.summary?.overview).toBe("2 note(s).");
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("reports a failed write as a non-fatal STORE_WRITE_FAILED and keeps going", async () => {
    const clock = new ManualClock(5);
    const inner = new InMemorySessionStore();
    let failing = true;
    const store: SessionStore = {
      putSession: (s) => inner.putSession(s),
      replaceTranscript: async () => undefined,
      appendSegment: (s) => (failing ? Promise.reject(new Error("disk full")) : inner.appendSegment(s)),
      appendGap: (id, gap) => inner.appendGap(id, gap),
      putNotes: (n) => inner.putNotes(n),
      putSummary: (s) => inner.putSummary(s),
      putSpeakers: (s) => inner.putSpeakers(s),
      putRepair: (r) => inner.putRepair(r),
      list: (n) => inner.list(n),
      overview: (n) => inner.overview(n),
      get: (id) => inner.get(id),
    };
    const errors: NotetakerEvent[] = [];
    const recorder = new SessionRecorder({ store, clock, emit: (e) => errors.push(e) });
    const session = contractSession("ses_1", 1);
    const segment = { id: "seg_1", sessionId: "ses_1", seq: 0, channel: "mic" as const, text: "x", startMs: 0, endMs: 1 };
    recorder.handle({ type: "session.started", sessionId: "ses_1", at: 1, session });
    recorder.handle({ type: "segment.final", sessionId: "ses_1", at: 2, segment });
    await recorder.flushed();
    expect(errors).toMatchObject([{ type: "error", code: "STORE_WRITE_FAILED", fatal: false, message: "disk full" }]);

    failing = false;
    recorder.handle({ type: "segment.final", sessionId: "ses_1", at: 3, segment });
    recorder.handle({ type: "session.paused", sessionId: "ses_1", at: 4 }); // nothing to store
    // A stretch without live text is stored beside the lines.
    recorder.handle({ type: "transcript.gap", sessionId: "ses_1", at: 5, gap: { channel: "mic", startMs: 2_000, endMs: 9_000 } });
    await recorder.flushed();
    expect((await inner.get("ses_1"))?.segments).toHaveLength(1);
    expect((await inner.get("ses_1"))?.gaps).toEqual([{ channel: "mic", startMs: 2_000, endMs: 9_000 }]);
  });
});
