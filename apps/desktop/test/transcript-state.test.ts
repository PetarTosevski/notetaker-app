import { describe, expect, it } from "vitest";
import type { NotetakerEvent, Session } from "@notetaker/protocol";
import { errorCopy, micErrorCode } from "../src/renderer/errors.js";
import { formatOffset, initialTranscript, parseGlossary, parseLanguages, reduceTranscript } from "../src/renderer/transcript-state.js";

const session: Session = {
  id: "ses_1",
  title: "t",
  profile: "meeting",
  status: "recording",
  channels: ["mic"],
  sttEngine: "fake",
  languages: [],
  createdAt: 0,
};
const base = { sessionId: "ses_1", at: 0 };
const fold = (events: NotetakerEvent[]) => events.reduce(reduceTranscript, initialTranscript);

describe("reduceTranscript", () => {
  it("shows partials until the final for the channel arrives", () => {
    const s = fold([
      { type: "session.started", ...base, session },
      { type: "segment.partial", ...base, partial: { sessionId: "ses_1", channel: "mic", text: "hel", startMs: 0 } },
    ]);
    expect(s.partials.mic?.text).toBe("hel");
    const done = reduceTranscript(s, {
      type: "segment.final",
      ...base,
      segment: { id: "seg_1", sessionId: "ses_1", seq: 0, channel: "mic", text: "Hello.", startMs: 0, endMs: 500 },
    });
    expect(done.partials).toEqual({});
    expect(done.segments.map((x) => x.text)).toEqual(["Hello."]);
  });

  it("tracks status through pause, resume, finalizing and end", () => {
    const statuses = [
      { type: "session.started", ...base, session },
      { type: "session.paused", ...base },
      { type: "session.resumed", ...base },
      { type: "session.finalizing", ...base },
      { type: "session.ended", ...base, session: { ...session, status: "done" } },
      { type: "notes.updated", ...base, notes: { sessionId: "ses_1", version: 1, coversThroughSeq: 0, sections: [], createdAt: 0 } },
    ] as NotetakerEvent[];
    const seen: string[] = [];
    statuses.reduce((s, e) => {
      const next = reduceTranscript(s, e);
      seen.push(next.status);
      return next;
    }, initialTranscript);
    expect(seen).toEqual(["recording", "paused", "recording", "finalizing", "done", "done"]);
  });

  it("records errors; a fatal one fails the session", () => {
    const s = fold([
      { type: "session.started", ...base, session },
      { type: "error", ...base, code: "STT_STREAM_FAILED", message: "x", fatal: false },
    ]);
    expect(s).toMatchObject({ status: "recording", error: { code: "STT_STREAM_FAILED", fatal: false } });
    const f = reduceTranscript(s, { type: "error", ...base, code: "STT_STREAM_FAILED", message: "x", fatal: true });
    expect(f.status).toBe("failed");
  });

  it("ignores events of another session, and resets on a new start", () => {
    const s = fold([{ type: "session.started", ...base, session }]);
    expect(reduceTranscript(s, { type: "session.paused", sessionId: "ses_2", at: 0 })).toBe(s);
    const next = reduceTranscript(s, { type: "session.started", sessionId: "ses_2", at: 0, session: { ...session, id: "ses_2" } });
    expect(next.session?.id).toBe("ses_2");
  });
});

describe("helpers", () => {
  it("formats offsets", () => {
    expect(formatOffset(0)).toBe("00:00");
    expect(formatOffset(65_400)).toBe("01:05");
    expect(formatOffset(3_723_000)).toBe("01:02:03");
  });

  it("parses a language list", () => {
    expect(parseLanguages("")).toEqual([]);
    expect(parseLanguages(" mk, EN  en,de ")).toEqual(["mk", "en", "de"]);
  });

  it("parses names with spaces in them, once each", () => {
    expect(parseGlossary(" , ")).toEqual([]);
    expect(parseGlossary("Ана,  Black   Mire;Ана\nБитола")).toEqual(["Ана", "Black Mire", "Битола"]);
  });

  it("has copy for every code the UI shows, and a fallback", () => {
    expect(errorCopy("STT_ENGINE_MISSING")).toMatch(/speech recognition/i);
    expect(errorCopy("STT_STREAM_FAILED", true)).not.toBe(errorCopy("STT_STREAM_FAILED"));
    expect(errorCopy("WHATEVER")).toContain("WHATEVER");
  });

  it("maps microphone failures to codes", () => {
    const err = (name: string) => Object.assign(new Error("x"), { name });
    expect(micErrorCode(err("NotAllowedError"))).toBe("MIC_DENIED");
    expect(micErrorCode(err("NotFoundError"))).toBe("MIC_NOT_FOUND");
    expect(micErrorCode(err("NotReadableError"))).toBe("MIC_FAILED");
    expect(micErrorCode("weird")).toBe("MIC_FAILED");
  });
});

describe("notes and summary", () => {
  const notes = (version: number) => ({
    type: "notes.updated" as const,
    ...base,
    notes: { sessionId: "ses_1", version, coversThroughSeq: 0, createdAt: 0, sections: [{ key: "topics", title: "Topics", items: [{ text: `v${version}`, sourceSegmentIds: [] }] }] },
  });

  it("keeps the latest notes version and clears them on a new session", () => {
    const s = fold([{ type: "session.started", ...base, session }, notes(2), notes(1)]);
    expect(s.notes?.version).toBe(2);
    expect(reduceTranscript(s, { type: "session.started", ...base, session }).notes).toBeUndefined();
  });

  it("stores the summary and clears a summary error it resolves", () => {
    const s = fold([
      { type: "session.started", ...base, session },
      { type: "error", ...base, code: "SUMMARY_FAILED", message: "x", fatal: false },
      { type: "summary.ready", ...base, summary: { sessionId: "ses_1", overview: "Done.", sections: [], createdAt: 0 } },
    ]);
    expect(s.summary?.overview).toBe("Done.");
    expect(s.error).toBeUndefined();
    const other = fold([
      { type: "session.started", ...base, session },
      { type: "error", ...base, code: "MIC_FAILED", message: "x", fatal: false },
      { type: "summary.ready", ...base, summary: { sessionId: "ses_1", overview: "Done.", sections: [], createdAt: 0 } },
    ]);
    expect(other.error?.code).toBe("MIC_FAILED");
  });

  it("has copy for the summary codes", () => {
    expect(errorCopy("SUMMARY_KEY_INVALID")).toMatch(/Settings/);
  });
});

describe("opening a stored session", () => {
  it("shows its transcript, notes and summary; an unfinished one is not live", async () => {
    const { stateFromRecord } = await import("../src/renderer/transcript-state.js");
    const segment = { id: "seg_1", sessionId: "ses_1", seq: 0, channel: "mic" as const, text: "Hi.", startMs: 0, endMs: 1 };
    const s = reduceTranscript(initialTranscript, { type: "record.loaded", record: { session: { ...session, status: "done" }, segments: [segment] } });
    expect(s).toMatchObject({ status: "done", segments: [segment], partials: {} });
    expect(stateFromRecord({ session, segments: [] }).status).toBe("failed"); // stored as "recording": interrupted
    // What it was left as is kept, so its recording can be continued.
    expect(stateFromRecord({ session, segments: [] }).interrupted).toEqual(session);
    expect(s.interrupted).toBeUndefined();
    // Once it runs again it is a live session like any other.
    const again = reduceTranscript(stateFromRecord({ session, segments: [] }), { type: "session.started", sessionId: session.id, at: 5, session });
    expect(again).toMatchObject({ status: "recording", interrupted: undefined });
  });
});

describe("session.attached", () => {
  it("keeps the running status, unlike a session opened from history", () => {
    const record = { session: { ...session, status: "paused" as const }, segments: [] };
    expect(reduceTranscript(initialTranscript, { type: "session.attached", record }).status).toBe("paused");
    expect(reduceTranscript(initialTranscript, { type: "record.loaded", record }).status).toBe("failed");
  });
});
