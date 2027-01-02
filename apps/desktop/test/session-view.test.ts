import { describe, expect, it } from "vitest";
import { besideSummary, chaptersOf, chapterTalkers, currentStep, sessionSteps, talkers, voiceTalk, wordsChanged, type StepsInput, transcribedBy } from "../src/renderer/session-view.js";

const line = (seq: number, seconds: number) => ({ seq, startMs: seq * 10_000, endMs: seq * 10_000 + seconds * 1000 });
// Six lines: Ана 30 s, speaker 2 15 s, speaker 3 1 s, one line without a speaker.
const lines = [line(0, 10), line(1, 5), line(2, 10), line(3, 8), line(4, 10), line(5, 10), line(6, 1)];
const voices = [1, 2, 1, undefined, 2, 1, 3];
const names = new Map([[1, "Ана"]]);

describe("talkers", () => {
  it("lists who talked, most first, with their part of the attributed talk", () => {
    const found = talkers(lines, voices, names);
    expect(found.map((t) => [t.label, t.ms, t.lines])).toEqual([
      ["Ана", 30_000, 3],
      ["Speaker 2", 15_000, 2],
      ["Speaker 3", 1_000, 1],
    ]);
    expect(found[0]!.share).toBeCloseTo(30 / 46);
    expect(found.map((t) => t.className)).toEqual(["voice-1", "voice-2", "voice-3"]);
  });

  it("is empty before the speakers are found", () => {
    expect(talkers(lines, lines.map(() => undefined), names)).toEqual([]);
  });
});

describe("chapters and speakers", () => {
  const chapters = [
    { title: "a", firstSeq: 0, lastSeq: 2 },
    { title: "b", firstSeq: 3, lastSeq: 6 },
  ];

  it("names the people who carry a chapter and leaves out a passing word", () => {
    expect(chapterTalkers(chapters[0]!, lines, voices, names).map((t) => t.label)).toEqual(["Ана", "Speaker 2"]);
    // Speaker 3 has 1 of 21 seconds of the second chapter.
    expect(chapterTalkers(chapters[1]!, lines, voices, names).map((t) => t.speaker)).toEqual([1, 2]);
  });

  it("lists the chapters a person talks in, most talk first", () => {
    expect(chaptersOf(1, chapters, lines, voices).map((c) => [c.chapter.title, c.ms])).toEqual([
      ["a", 20_000],
      ["b", 10_000],
    ]);
    expect(chaptersOf(3, chapters, lines, voices).map((c) => c.chapter.title)).toEqual(["b"]);
    expect(chaptersOf(9, chapters, lines, voices)).toEqual([]);
  });
});

describe("sessionSteps", () => {
  const nothing: StepsInput = { lines: 0, people: undefined, named: 0, hasSummary: false, keySet: true, transcription: undefined, speakers: undefined, summary: undefined };
  const states = (i: Partial<StepsInput>) => sessionSteps({ ...nothing, ...i }).map((s) => s.state);

  it("waits for the earlier step", () => {
    expect(states({})).toEqual(["waiting", "waiting", "waiting", "waiting"]);
    expect(states({ transcription: { state: "ready", progress: 0 } })).toEqual(["todo", "waiting", "waiting", "waiting"]);
  });

  it("shows a running step with its progress", () => {
    const steps = sessionSteps({ ...nothing, transcription: { state: "running", progress: 0.426 } });
    expect(steps[0]).toMatchObject({ state: "running", progress: 0.426, note: "42%" });
  });

  it("offers speakers and the summary once there is text", () => {
    const withText = { lines: 12, transcription: { state: "done" as const, progress: 1 }, speakers: { state: "ready" as const, progress: 0 } };
    expect(states(withText)).toEqual(["done", "todo", "waiting", "todo"]);
    expect(sessionSteps({ ...nothing, ...withText, keySet: false })[3]).toMatchObject({ state: "waiting", note: "Needs an Anthropic API key" });
    // A live session has text but no recording to listen to.
    expect(states({ lines: 12 })).toEqual(["done", "waiting", "waiting", "todo"]);
  });

  it("counts the names and finishes when everyone has one", () => {
    const found = { lines: 12, people: 3, speakers: { state: "done" as const, progress: 1 } };
    expect(sessionSteps({ ...nothing, ...found, named: 1 })[2]).toMatchObject({ state: "todo", note: "1 of 3 named" });
    expect(states({ ...found, named: 3, hasSummary: true })).toEqual(["done", "done", "done", "done"]);
  });

  it("says where a stopped step is", () => {
    expect(sessionSteps({ ...nothing, transcription: { state: "partial", progress: 0.5 } })[0]).toMatchObject({ state: "todo", note: "Stopped at 50%" });
  });
});

describe("currentStep", () => {
  const nothing: StepsInput = { lines: 0, people: undefined, named: 0, hasSummary: false, keySet: true, transcription: undefined, speakers: undefined, summary: undefined };

  it("is the step that runs, else the first that can be started", () => {
    const found = { lines: 12, people: 3, named: 1, speakers: { state: "done" as const, progress: 1 } };
    expect(currentStep(sessionSteps({ ...nothing, ...found }))).toBe("names");
    expect(currentStep(sessionSteps({ ...nothing, ...found, summary: { state: "running", progress: 0.2 } }))).toBe("summary");
    expect(currentStep(sessionSteps(nothing))).toBeUndefined();
  });
});

describe("besideSummary", () => {
  const sections = [
    { key: "topics", items: ["a"] },
    { key: "action-items", items: ["b"] },
    { key: "threads", items: [] },
  ];

  it("picks the profile's list when it has items", () => {
    expect(besideSummary("meeting", sections)?.key).toBe("action-items");
    expect(besideSummary("ttrpg-session", sections)).toBeUndefined();
    expect(besideSummary("something-else", sections)).toBeUndefined();
  });
});

describe("voiceTalk", () => {
  it("adds up each speaker's talk and keeps their longest turn", () => {
    const turn = (speaker: number, startMs: number, endMs: number) => ({ speaker, startMs, endMs });
    const found = voiceTalk([turn(1, 0, 4_000), turn(2, 4_000, 5_000), turn(1, 5_000, 15_000), turn(1, 20_000, 22_000)]);
    expect(found.get(1)).toEqual({ ms: 16_000, longest: turn(1, 5_000, 15_000) });
    expect(found.get(2)?.ms).toBe(1_000);
    expect(found.get(3)).toBeUndefined();
  });
});

describe("wordsChanged", () => {
  it("tells other words from punctuation and capital letters", () => {
    expect(wordsChanged("бараф во академска", "Барав во Академска.")).toBe(true);
    expect(wordsChanged("барав во академска да", "Барав во Академска, да...")).toBe(false);
    expect(wordsChanged("хуман биинг anymore", "human being anymore")).toBe(true);
    expect(wordsChanged("лајтновелзот", "light novels-от")).toBe(true);
  });
});

describe("who made the transcript", () => {
  it("is said in words, with the model when it is known", () => {
    expect(transcribedBy("none", undefined)).toBe("Not transcribed");
    expect(transcribedBy("soniox-async", "stt-async-v4")).toBe("Soniox (stt-async-v4)");
    expect(transcribedBy("whisper-local", undefined)).toBe("This laptop");
  });
});
