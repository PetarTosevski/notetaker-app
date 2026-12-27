import { describe, expect, it } from "vitest";
import { describeBatchTranscriberContract } from "@notetaker/core/testing";
import { findPauses, toLines, WhisperBatchTranscriber } from "../src/index.js";
import { FakeTranscriber, quiet, tone } from "./helpers.js";

const w = (text: string, startMs: number, endMs: number) => ({ text, startMs, endMs });
const words = [w("Добар", 200, 500), w("ден.", 500, 900), w("Почнуваме", 950, 1_500), w("сега", 1_400, 1_800), w("па", 4_000, 4_200), w("крај", 4_900, 5_600)];

describeBatchTranscriberContract("whisper", {
  make: () => new WhisperBatchTranscriber(new FakeTranscriber([{ text: "x", words }]), "large"),
  makeFailing: () => new WhisperBatchTranscriber(new FakeTranscriber([new Error("down")])),
  speech: tone(5_000),
});

describe("WhisperBatchTranscriber", () => {
  it("splits at sentences and long stretches, and keeps times inside the clip", () => {
    expect(toLines(words, [], 5_000)).toEqual([
      { text: "Добар ден.", startMs: 200, endMs: 900 },
      { text: "Почнуваме сега па крај", startMs: 950, endMs: 5_000 },
    ]);
    const long = Array.from({ length: 20 }, (_, i) => w(`w${i}`, i * 1_000, i * 1_000 + 900));
    expect(toLines(long, [], 20_000).map((l) => l.startMs)).toEqual([0, 8_000, 16_000]);
  });

  it("splits once at each pause, whatever times Whisper gives the words in it", () => {
    const smeared = [w("прв", 0, 1_000), w("дел", 1_000, 2_600), w("втор", 2_600, 3_100), w("дел", 3_100, 4_000)];
    expect(toLines(smeared, [{ startMs: 1_500, endMs: 3_300 }], 5_000).map((l) => l.text)).toEqual(["прв дел", "втор дел"]);
  });

  it("joins a word cut by a segment, unless there is a pause", () => {
    const pieces = [w("или", 6_000, 6_300), w("пес", 6_300, 6_700), { ...w("ни", 6_700, 7_000), glued: true as const }];
    expect(toLines(pieces, [], 28_000).map((l) => l.text)).toEqual(["или песни"]);
    // Also when the line is full: a word is never split over two lines.
    expect(toLines([w("а", 0, 7_800), w("пес", 7_800, 7_950), { ...w("ни", 7_950, 8_300), glued: true }], [], 28_000).map((l) => l.text)).toEqual(["а песни"]);
    const turn = [w("живот", 19_300, 19_700), { ...w("сателитот", 20_000, 21_000), glued: true as const }];
    expect(toLines(turn, [{ startMs: 18_900, endMs: 21_300 }], 28_000).map((l) => l.text)).toEqual(["живот", "сателитот"]);
  });

  it("finds pauses next to loud and to quiet speakers alike", () => {
    const parts = [tone(2_000, 0.5), quiet(900), tone(2_000, 0.01), quiet(200), tone(1_000, 0.01), quiet(600), tone(1_000, 0.01), quiet(2_000)];
    const samples = Int16Array.from(parts.flatMap((p) => [...p]));
    const found = findPauses(samples);
    expect(found).toHaveLength(2);
    expect(Math.abs(found[0]!.startMs - 2_000)).toBeLessThanOrEqual(30);
    expect(Math.abs(found[1]!.startMs - 6_100)).toBeLessThanOrEqual(30);
  });

  it("uses the session's language and the previous text", async () => {
    const fake = new FakeTranscriber([{ text: "Здраво" }]);
    const lines = await new WhisperBatchTranscriber(fake).transcribe({ samples: tone(2_000), languages: ["mk"], previousText: "Претходно" });
    expect(lines).toEqual([{ text: "Здраво", startMs: 0, endMs: 2_000, language: "mk" }]);
    expect(fake.requests[0]).toMatchObject({ language: "mk", prompt: "Претходно" });
  });

  it("puts the glossary first and never lets earlier text push it out", async () => {
    const fake = new FakeTranscriber([{ text: "а" }, { text: "б" }]);
    const whisper = new WhisperBatchTranscriber(fake);
    const glossary = ["Мирјана", "Black Mire"];
    await whisper.transcribe({ samples: tone(1_000), languages: ["mk"], glossary });
    expect(fake.requests[0]!.prompt).toBe("Мирјана, Black Mire.");
    await whisper.transcribe({ samples: tone(1_000), languages: ["mk"], glossary, previousText: `${"x".repeat(900)} крај` });
    const { prompt } = fake.requests[1]!;
    expect(prompt).toMatch(/^Мирјана, Black Mire\. x+ крај$/);
    expect(prompt!.length).toBeLessThanOrEqual(400);
  });

  it("returns nothing when nothing was said", async () => {
    expect(await new WhisperBatchTranscriber(new FakeTranscriber([{ text: "" }])).transcribe({ samples: tone(1_000), languages: [] })).toEqual([]);
  });
});
