import { describe, expect, it } from "vitest";
import { channelLabel, elapsedMs, FOLLOWING, isAtEnd, newLinesSince, onScrolled, placeGaps, segmentStarts, levelPercent } from "../src/renderer/live-view.js";

describe("elapsedMs", () => {
  it("counts from the start to now, or to the end once ended", () => {
    expect(elapsedMs(undefined, 5000)).toBeUndefined();
    expect(elapsedMs({}, 5000)).toBeUndefined();
    expect(elapsedMs({ startedAt: 1000 }, 5000)).toBe(4000);
    expect(elapsedMs({ startedAt: 1000, endedAt: 3000 }, 9000)).toBe(2000);
    expect(elapsedMs({ startedAt: 1000 }, 500)).toBe(0);
  });
});

describe("following the transcript's end", () => {
  const at = (scrollTop: number) => ({ scrollTop, clientHeight: 500, scrollHeight: 2000 });

  it("treats a little slack before the end as the end", () => {
    expect(isAtEnd(at(1500))).toBe(true);
    expect(isAtEnd(at(1460))).toBe(true);
    expect(isAtEnd(at(1400))).toBe(false);
  });

  it("stops following when the reader scrolls up and counts the lines since", () => {
    let f = onScrolled(FOLLOWING, false, 40);
    expect(f.following).toBe(false);
    expect(newLinesSince(f, 40)).toBe(0);
    // Scrolling further up doesn't reset the count.
    f = onScrolled(f, false, 43);
    expect(newLinesSince(f, 46)).toBe(6);
  });

  it("follows again at the end", () => {
    const away = onScrolled(FOLLOWING, false, 10);
    expect(onScrolled(away, true, 20)).toBe(FOLLOWING);
    expect(newLinesSince(FOLLOWING, 99)).toBe(0);
  });
});

describe("transcript labels", () => {
  it("names the mic Room and system audio Call", () => {
    expect(channelLabel("mic")).toEqual({ label: "Room", className: "room" });
    expect(channelLabel("system")).toEqual({ label: "Call", className: "call" });
  });

  it("maps segment ids to start times for note timestamps", () => {
    const seg = (id: string, startMs: number) => ({ id, sessionId: "ses_1", seq: 0, channel: "mic" as const, text: "x", startMs, endMs: startMs + 1 });
    expect(segmentStarts([seg("seg_a", 10), seg("seg_b", 20)]).get("seg_b")).toBe(20);
  });
});

describe("history filters", async () => {
  const { countByProfile, filterSessions, sessionState, statusLabel } = await import("../src/renderer/sessions.js");
  const list = [
    { title: "The Hollow Lantern, session 7", profile: "ttrpg-session" },
    { title: "Weekly product sync", profile: "meeting" },
    { title: "Vendor call", profile: "meeting" },
  ];

  it("filters by profile and by title, ignoring case", () => {
    expect(filterSessions(list, { query: "", profile: "meeting" }).map((s) => s.title)).toEqual(["Weekly product sync", "Vendor call"]);
    expect(filterSessions(list, { query: "  LANTERN ", profile: "all" })).toHaveLength(1);
    expect(filterSessions(list, { query: "lantern", profile: "meeting" })).toEqual([]);
  });

  it("counts sessions per profile and names statuses", () => {
    expect(countByProfile(list).get("meeting")).toBe(2);
    expect(statusLabel({ status: "done", sttEngine: "whisper-local" }).label).toBe("Done");
    expect(statusLabel({ status: "done", sttEngine: "none" }).label).toBe("Recorded");
    expect(statusLabel({ status: "recording", sttEngine: "none" })).toEqual({ label: "Interrupted", tone: "warn" });
    expect(filterSessions(list, { query: "", profile: "all", only: (s) => s.title.startsWith("V") }).map((s) => s.title)).toEqual(["Vendor call"]);

    // What a session's row says: what runs now, else the next thing to do.
    const done = { status: "done" as const, sttEngine: "whisper-local" };
    const at = { sessionId: "s", transcribed: true, summarized: false };
    expect(sessionState(done, undefined)).toEqual({ label: "Done", tone: "ok", unfinished: false });
    expect(sessionState({ status: "recording", sttEngine: "none" }, at)).toMatchObject({ label: "Interrupted", unfinished: true });
    expect(sessionState({ status: "failed", sttEngine: "none" }, at)).toEqual({ label: "Failed", tone: "err", unfinished: false });
    expect(sessionState(done, { ...at, summarized: true })).toEqual({ label: "Summary ready", tone: "ok", unfinished: false });
    expect(sessionState(done, { ...at, people: 4, named: 3 }).line).toBe("Transcribed. 1 voice has no name yet.");
    expect(sessionState(done, { ...at, people: 4 }).label).toBe("Name the speakers");
    expect(sessionState(done, { ...at, running: { step: "speakers", progress: 0.4 } }).label).toBe("Finding the speakers, 40%");
    expect(sessionState(done, { ...at, running: { step: "transcript", progress: 0 } }).label).toBe("Transcribing");
    expect(sessionState(done, { ...at, running: { step: "summary", progress: 0.5 } })).toMatchObject({ label: "Writing the summary", unfinished: true });
    expect(sessionState(done, { ...at, running: { step: "repair", progress: 0.5 } }).label).toBe("Repairing words");
  });
});

describe("levelPercent", () => {
  it("shows quiet speech clearly and stays within 0..100", () => {
    expect(levelPercent(0)).toBe(0);
    expect(levelPercent(0.0001)).toBe(0);
    expect(levelPercent(0.03)).toBeGreaterThan(40);
    expect(levelPercent(1)).toBe(100);
    expect(levelPercent(2)).toBe(100);
  });
});

describe("placeGaps", () => {
  const line = (id: string, startMs: number, channel: "mic" | "system" = "mic") => ({ id, channel, startMs });
  it("puts a stretch without text before the line where the text went on, or at the end", () => {
    const lines = [line("a", 1_000), line("b", 5_000), line("c", 70_000, "system"), line("d", 95_000), line("e", 99_000)];
    const inside = { channel: "mic" as const, startMs: 9_000, endMs: 94_000 };
    const callOnly = { channel: "system" as const, startMs: 80_000, endMs: 120_000 };
    const toTheEnd = { channel: "mic" as const, startMs: 100_000, endMs: 130_000 };
    const placed = placeGaps(lines, [inside, callOnly, toTheEnd]);
    // The call's line at 70 s is another channel: it doesn't end the room's gap.
    expect([...placed.before]).toEqual([["d", [inside]]]);
    expect(placed.atEnd).toEqual([callOnly, toTheEnd]);
    expect(placeGaps([], [inside])).toEqual({ before: new Map(), atEnd: [inside] });
    expect(placeGaps(lines, []).atEnd).toEqual([]);
  });

  it("keeps two stretches that end at the same line in their order", () => {
    const first = { channel: "mic" as const, startMs: 1_000, endMs: 2_000 };
    const second = { channel: "mic" as const, startMs: 3_000, endMs: 4_000 };
    expect(placeGaps([line("a", 5_000)], [first, second]).before.get("a")).toEqual([first, second]);
  });
});
