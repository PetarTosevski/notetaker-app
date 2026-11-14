import { describe, expect, it } from "vitest";
import { channelLabel, elapsedMs, FOLLOWING, isAtEnd, newLinesSince, onScrolled, segmentStarts } from "../src/renderer/live-view.js";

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
