import { describe, expect, it } from "vitest";
import { NotetakerEvent } from "@notetaker/protocol";
import {
  FakeSttEngine,
  FakeSummarizer,
  ManualClock,
  meetingProfile,
  NotetakerError,
  RecordingSession,
  SequentialIds,
  SessionNotes,
  type FakeUtterance,
} from "../src/index.js";
import { silence } from "../src/testing/index.js";

const MIN = 60_000;

// One utterance per minute of audio.
const SCRIPT: FakeUtterance[] = Array.from({ length: 8 }, (_, i) => ({
  text: `Point number ${i + 1}.`,
  startMs: i * MIN + 1_000,
  endMs: i * MIN + 5_000,
}));

function setup(summarizer = new FakeSummarizer()) {
  const clock = new ManualClock(1_700_000_000_000);
  const session = new RecordingSession(
    { title: "Weekly", profile: "meeting", channels: ["mic"] },
    { engine: new FakeSttEngine(SCRIPT), clock, ids: new SequentialIds() },
  );
  const events: NotetakerEvent[] = [];
  const notes = new SessionNotes(session.id, session.transcript, {
    summarizer,
    profile: meetingProfile,
    clock,
    intervalMs: 3 * MIN,
    emit: (e) => events.push(NotetakerEvent.parse(e)),
  });
  session.subscribe((e) => notes.handle(e));
  /** Feeds `minutes` of audio, advancing the wall clock with it. */
  const play = (minutes: number) => {
    for (const f of silence(minutes * MIN, { frameMs: 1000 })) {
      clock.advance(1000);
      session.pushAudio(f);
    }
  };
  const ofType = <T extends NotetakerEvent["type"]>(type: T) =>
    events.filter((e): e is Extract<NotetakerEvent, { type: T }> => e.type === type);
  return { clock, session, notes, summarizer, events, play, ofType };
}

describe("SessionNotes", () => {
  it("updates notes at most once per interval, sending only new transcript", async () => {
    const { session, notes, summarizer, play, ofType } = setup();
    await session.start();
    play(2.5);
    await notes.idle();
    expect(ofType("notes.updated")).toHaveLength(0); // interval not reached yet

    play(1); // 3.5 min: segment 4 triggers the first pass
    await notes.idle();
    const first = ofType("notes.updated");
    expect(first).toHaveLength(1);
    expect(first[0]?.notes).toMatchObject({ version: 1, coversThroughSeq: 3 });
    expect(summarizer.calls[0]?.request.segments.map((s) => s.seq)).toEqual([0, 1, 2, 3]);

    play(3.5); // 7 min
    await notes.idle();
    const updates = ofType("notes.updated");
    expect(updates.map((u) => u.notes.version)).toEqual([1, 2]);
    expect(summarizer.calls[1]?.request.segments.map((s) => s.seq)).toEqual([4, 5, 6]);
    expect(summarizer.calls[1]?.request.previous).toEqual(first[0]?.notes.sections);
    // Notes are full replacements in the profile's layout, backed by segments.
    const sections = updates[1]?.notes.sections ?? [];
    expect(sections.map((s) => s.key)).toEqual(meetingProfile.sections.map((s) => s.key));
    expect(sections[0]?.items.map((i) => i.sourceSegmentIds[0])).toEqual(session.transcript.all().map((s) => s.id));
  });

  it("writes the final summary from the last notes plus the rest of the transcript", async () => {
    const { session, notes, summarizer, play, ofType } = setup();
    await session.start();
    play(4);
    await session.stop();
    const summary = await notes.finish();
    const ready = ofType("summary.ready");
    expect(ready).toHaveLength(1);
    expect(ready[0]?.summary).toEqual(summary);
    expect(summary?.overview).toBe("4 note(s).");
    const last = summarizer.calls.at(-1);
    expect(last?.kind).toBe("summary");
    // The 3-min pass already covered every segment; the summary gets the notes.
    expect(last?.request.segments).toEqual([]);
    expect(last?.request.previous[0]?.items).toHaveLength(4);
  });

  it("reports a failed pass as a non-fatal SUMMARY_FAILED and retries on the next interval", async () => {
    const summarizer = new FakeSummarizer();
    const { session, notes, play, ofType } = setup(summarizer);
    summarizer.failNext();
    await session.start();
    play(3.5);
    await notes.idle();
    expect(ofType("error")).toMatchObject([{ code: "SUMMARY_FAILED", fatal: false }]);
    expect(ofType("notes.updated")).toHaveLength(0);
    expect(session.currentStatus).toBe("recording");

    play(3);
    await notes.idle();
    const [update] = ofType("notes.updated");
    expect(update?.notes).toMatchObject({ version: 1, coversThroughSeq: 6 });
  });

  it("keeps a NotetakerError's own code", async () => {
    const summarizer = new FakeSummarizer();
    summarizer.updateNotes = () => Promise.reject(new NotetakerError("SUMMARY_UNAVAILABLE"));
    const { session, notes, play, ofType } = setup(summarizer);
    await session.start();
    play(3.5);
    await notes.idle();
    expect(ofType("error")[0]?.code).toBe("SUMMARY_UNAVAILABLE");
  });

  it("retries a failed final summary on request, and summarizes only once", async () => {
    const summarizer = new FakeSummarizer();
    const { session, notes, play, ofType } = setup(summarizer);
    await session.start();
    play(1);
    summarizer.failNext();
    await session.stop();
    expect(await notes.finish()).toBeUndefined();
    expect(ofType("error")[0]?.code).toBe("SUMMARY_FAILED");

    const summary = await notes.retrySummary();
    expect(summary?.overview).toBe("1 note(s).");
    expect(await notes.retrySummary()).toBe(summary);
    expect(await notes.finish()).toBe(summary);
    expect(ofType("summary.ready")).toHaveLength(1);
  });

  it("writes no summary when nothing was said", async () => {
    const { session, notes, summarizer, ofType } = setup();
    await session.start();
    await session.stop();
    expect(await notes.finish()).toBeUndefined();
    expect(summarizer.calls).toEqual([]);
    expect(ofType("summary.ready")).toEqual([]);
  });

  it("summarizes what it has when the session fails", async () => {
    const { session, notes, play, ofType } = setup();
    await session.start();
    play(1);
    notes.handle({ type: "error", sessionId: session.id, at: 0, code: "STT_STREAM_FAILED", message: "x", fatal: true });
    await notes.idle();
    expect(ofType("summary.ready")).toHaveLength(1);
  });

  it("tick() runs a pass after the interval even without new speech events", async () => {
    const { clock, session, notes, play, ofType } = setup();
    await session.start();
    play(1);
    await notes.tick();
    expect(ofType("notes.updated")).toHaveLength(0);
    clock.advance(3 * MIN);
    await notes.tick();
    expect(ofType("notes.updated")).toHaveLength(1);
    clock.advance(3 * MIN);
    await notes.tick(); // nothing new: no pass
    expect(ofType("notes.updated")).toHaveLength(1);
    expect(notes.currentSections()[0]?.items).toHaveLength(1);
  });

  it("ignores other sessions' events", async () => {
    const { notes, summarizer } = setup();
    notes.handle({ type: "session.ended", sessionId: "ses_other", at: 0, session: { id: "ses_other", title: "", profile: "meeting", status: "done", channels: ["mic"], sttEngine: "fake", languages: [], createdAt: 0 } });
    await notes.idle();
    expect(summarizer.calls).toEqual([]);
    expect(notes.finalSummary()).toBeUndefined();
  });
});
