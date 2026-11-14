import { describe, expect, it } from "vitest";
import type { TranscriptSegment } from "@notetaker/protocol";
import { formatOffset, TranscriptStore } from "../src/index.js";

function seg(seq: number, startMs: number, text: string, extra: Partial<TranscriptSegment> = {}): TranscriptSegment {
  return { id: `seg_${seq}`, sessionId: "ses_1", seq, channel: "mic", text, startMs, endMs: startMs + 500, ...extra };
}

describe("TranscriptStore", () => {
  it("appends finals in seq order and rejects gaps", () => {
    const store = new TranscriptStore();
    store.appendFinal(seg(0, 0, "a"));
    expect(() => store.appendFinal(seg(2, 0, "c"))).toThrow(/expected seq 1/);
    expect(store.nextSeq).toBe(1);
  });

  it("returns segments after a seq", () => {
    const store = new TranscriptStore();
    [0, 1, 2].forEach((i) => store.appendFinal(seg(i, i * 1000, `t${i}`)));
    expect(store.since(-1)).toHaveLength(3);
    expect(store.since(0).map((s) => s.seq)).toEqual([1, 2]);
    expect(store.since(2)).toEqual([]);
  });

  it("replaces a channel's partial and clears it when a final arrives", () => {
    const store = new TranscriptStore();
    store.setPartial({ sessionId: "ses_1", channel: "mic", text: "hel", startMs: 0 });
    store.setPartial({ sessionId: "ses_1", channel: "mic", text: "hello", startMs: 0 });
    store.setPartial({ sessionId: "ses_1", channel: "system", text: "hi", startMs: 0 });
    expect(store.currentPartials().map((p) => p.text)).toEqual(["hello", "hi"]);
    store.appendFinal(seg(0, 0, "hello"));
    expect(store.currentPartials().map((p) => p.text)).toEqual(["hi"]);
  });

  it("renders text in time order across channels with speaker or channel labels", () => {
    const store = new TranscriptStore();
    store.appendFinal(seg(0, 5000, "second", { speaker: "GM" }));
    store.appendFinal(seg(1, 1000, "first", { channel: "system" }));
    expect(store.toText()).toBe("[00:01] system: first\n[00:05] GM: second");
  });
});

describe("formatOffset", () => {
  it.each([
    [0, "00:00"],
    [61_000, "01:01"],
    [3_600_000, "01:00:00"],
    [3_725_999, "01:02:05"],
  ])("%i ms → %s", (ms, out) => expect(formatOffset(ms)).toBe(out));
});
