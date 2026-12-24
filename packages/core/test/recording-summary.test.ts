import { describe, expect, it } from "vitest";
import { Summary, type SummaryLogStep } from "@notetaker/protocol";
import { carryNames, chapterStarts, ManualClock, meetingProfile, speakerLabels, spokenLines, summarizeRecording, usableSuggestions, type RecordingSummarizer, type SpokenLine } from "../src/index.js";
import { describeRecordingSummarizerContract, sampleLines } from "../src/testing/index.js";

const lines: SpokenLine[] = Array.from({ length: 40 }, (_, i) => ({ id: `g${i}`, seq: i, startMs: i * 1_000, endMs: i * 1_000 + 900, who: "Speaker 1", text: `t${i}` }));

/** Ten lines a chapter; cites a line of another chapter and an unknown one. */
class Fake implements RecordingSummarizer {
  readonly model = "fake-model";
  calls: string[] = [];
  constructor(private readonly failOn?: string) {}
  private step(name: string) {
    this.calls.push(name);
    if (name === this.failOn) throw new Error("overloaded");
  }
  async outline({ lines: all }: { lines: readonly SpokenLine[] }) {
    this.step("outline");
    return all.filter((_, i) => i % 10 === 0).map((l) => ({ title: `From ${l.id}`, firstId: l.id }));
  }
  async chapter({ index, lines: own }: { index: number; lines: readonly SpokenLine[] }) {
    this.step(`chapter ${index}`);
    const items = [{ text: ` point ${index} `, sourceSegmentIds: [own[0]!.id, "nope"] }, { text: " ", sourceSegmentIds: [] }];
    return { brief: `Chapter ${index}`, details: items, sections: [{ key: "decisions", title: "?", items }, { key: "invented", title: "?", items }] };
  }
  async whole({ chapters }: { chapters: readonly { sections: { items: { text: string; sourceSegmentIds: string[] }[] }[] }[] }) {
    this.step("whole");
    return { keynote: " All. ", overview: `${chapters.length} chapters`, sections: [{ key: "decisions", title: "", items: chapters.flatMap((c) => c.sections.flatMap((s) => s.items)) }] };
  }
}
class Lenient extends Fake {
  override async chapter(r: { index: number; lines: readonly SpokenLine[] }) {
    const c = await super.chapter(r);
    const items = c.details.slice(0, 1).map((d) => ({ ...d, sourceSegmentIds: d.sourceSegmentIds.slice(0, 1) }));
    return { ...c, details: items, sections: [{ key: "decisions", title: "Decisions", items }] };
  }
}
describeRecordingSummarizerContract("fake", () => new Lenient());

const run = (summarizer: RecordingSummarizer, steps: SummaryLogStep[] = [], over = {}) =>
  summarizeRecording({ sessionId: "s", lines, profile: meetingProfile, summarizer, clock: new ManualClock(7), log: { load: async () => [...steps], append: async (s) => void steps.push(s) }, ...over });

describe("summarizeRecording", () => {
  it("covers every line once, and cites only lines that exist", async () => {
    const progress: number[] = [];
    const s = Summary.parse(await run(new Fake(), [], { onProgress: (f: number) => progress.push(f) }));
    expect(s).toMatchObject({ keynote: "All.", overview: "4 chapters", model: "fake-model", createdAt: 7 });
    expect(s.chapters!.map((c) => [c.firstSeq, c.lastSeq])).toEqual([[0, 9], [10, 19], [20, 29], [30, 39]]);
    expect(s.chapters![1]).toMatchObject({ startMs: 10_000, endMs: 19_900, brief: "Chapter 1", details: [{ text: "point 1", sourceSegmentIds: ["g10"] }] });
    expect(s.sections.map((x) => x.key)).toEqual(meetingProfile.sections.map((x) => x.key));
    expect(s.sections.find((x) => x.key === "decisions")!.items).toHaveLength(4);
    expect(progress.at(-1)).toBe(1);
  });

  it("pays for a finished step only once when a later one fails", async () => {
    const steps: SummaryLogStep[] = [];
    await expect(run(new Fake("chapter 3"), steps)).rejects.toThrow("overloaded");
    const again = new Fake();
    expect((await run(again, steps)).chapters).toHaveLength(4);
    expect(again.calls).not.toContain("outline");
    expect(again.calls).not.toContain("chapter 0");
    expect(again.calls).toContain("chapter 3");
  });

  it("stops before the next request when asked to", async () => {
    const fake = new Fake();
    await expect(run(fake, [], { beforeStep: async () => { if (fake.calls.length > 0) throw new Error("stop"); } })).rejects.toThrow("stop");
    expect(fake.calls).toEqual(["outline"]);
  });

  it("repairs any outline", () => {
    const at = (...ids: string[]) => chapterStarts(ids.map((firstId, i) => ({ title: `T${i}`, firstId })), lines).map((c) => c.firstSeq);
    expect(at("g20", "g5", "g5", "zzz")).toEqual([0, 20]);
    expect(at()).toEqual([0]);
  });
});

describe("speaker names", () => {
  const turn = (startMs: number, endMs: number, speaker: number) => ({ channel: "mic" as const, startMs, endMs, speaker });
  const speakers = { sessionId: "s", createdAt: 0, turns: [turn(0, 900, 1), turn(1_000, 1_900, 2)], renames: [{ speaker: 2, name: "Ана", at: 1 }, { speaker: 1, name: "Бојан", at: 2 }, { speaker: 1, name: "", at: 3 }] };
  const segments = [0, 1, 9].map((n) => ({ id: `g${n}`, sessionId: "s", seq: n, channel: "mic" as const, text: "x", startMs: n * 1_000, endMs: n * 1_000 + 500 }));

  it("label lines with the latest name, the number, or nothing", () => {
    expect(speakerLabels(segments, speakers)).toEqual(["Speaker 1", "Ана", undefined]);
    expect(spokenLines(segments, speakerLabels(segments, speakers)).map((l) => l.who)).toEqual(["Speaker 1", "Ана", "Room"]);
    expect(speakerLabels(segments, undefined)).toEqual([undefined, undefined, undefined]);
  });

  it("stay with the person when speakers are grouped again", () => {
    expect(carryNames(speakers, [turn(0, 900, 3), turn(1_000, 1_500, 1), turn(1_500, 1_900, 2)], 9)).toEqual([{ speaker: 1, name: "Ана", at: 9 }]);
  });

  it("are suggested only with a line that shows them", () => {
    const s = (speaker: number, name: string, segmentId: string, confident = false) => ({ speaker, name, segmentId, confident });
    expect(usableSuggestions([s(2, "Ана", "seg_1"), s(2, "Марија", "seg_2", true), s(1, "Петар", "nope"), s(9, "X", "seg_1")], [1, 2], sampleLines)).toEqual([s(2, "Марија", "seg_2", true)]);
  });
});
