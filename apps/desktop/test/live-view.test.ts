import { describe, expect, it } from "vitest";
import { channelLabel, elapsedMs, FOLLOWING, isAtEnd, newLinesSince, onScrolled, segmentStarts, levelPercent } from "../src/renderer/live-view.js";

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
  const { countByProfile, filterSessions, statusLabel } = await import("../src/renderer/sessions.js");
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
