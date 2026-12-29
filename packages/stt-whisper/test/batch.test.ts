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

  it("uses the session's language and the full window, without a prompt", async () => {
    const fake = new FakeTranscriber([{ text: "Здраво" }]);
    const lines = await new WhisperBatchTranscriber(fake).transcribe({ samples: tone(2_000), languages: ["mk"] });
    expect(lines).toEqual([{ text: "Здраво", startMs: 0, endMs: 2_000, language: "mk" }]);
    expect(fake.requests[0]).toMatchObject({ language: "mk", fullWindow: true });
    expect(fake.requests[0]).not.toHaveProperty("prompt");
  });

  it("sends the glossary as the prompt", async () => {
    const fake = new FakeTranscriber([{ text: "а" }]);
    await new WhisperBatchTranscriber(fake).transcribe({ samples: tone(1_000), languages: ["mk"], glossary: ["Мирјана", "Black Mire"] });
    expect(fake.requests[0]!.prompt).toBe("Мирјана, Black Mire.");
  });

  it("returns nothing when nothing was said", async () => {
    expect(await new WhisperBatchTranscriber(new FakeTranscriber([{ text: "" }])).transcribe({ samples: tone(1_000), languages: [] })).toEqual([]);
  });

  describe("a long clip with talking in it that came back nearly empty", () => {
    // 9 s of talk, a pause of 1 s, 10 s of talk.
    const talk = Int16Array.from([...tone(9_000), ...quiet(1_000), ...tone(10_000)]);
    const hear = (replies: ConstructorParameters<typeof FakeTranscriber>[0]) => {
      const fake = new FakeTranscriber(replies);
      return { fake, lines: new WhisperBatchTranscriber(fake).transcribe({ samples: talk, languages: ["mk"], glossary: ["Ана"] }) };
    };

    it("is heard again as two halves cut at the pause, each at its own time", async () => {
      const { fake, lines } = hear([{ text: "..." }, { text: "првата половина од она што се рече" }, { text: "и втората половина по паузата" }]);
      expect(await lines).toEqual([
        { text: "првата половина од она што се рече", startMs: 0, endMs: 9_495, language: "mk" },
        { text: "и втората половина по паузата", startMs: 9_495, endMs: 20_000, language: "mk" },
      ]);
      expect(fake.requests.map((r) => r.durationMs)).toEqual([20_000, 9_495, 10_505]);
      expect(fake.requests.every((r) => r.prompt === "Ана." && r.language === "mk")).toBe(true);
    });

    it("keeps the first result when the halves say no more", async () => {
      const { lines } = hear([{ text: "само малку" }, { text: "..." }, { text: "малку" }]);
      expect((await lines).map((l) => l.text)).toEqual(["само малку"]);
    });

    it("is heard once when it has enough text, is short, or is a quiet room", async () => {
      const enough = hear([{ text: "а".repeat(80) }]);
      await enough.lines;
      expect(enough.fake.requests).toHaveLength(1);

      const short = new FakeTranscriber([{ text: "..." }]);
      await new WhisperBatchTranscriber(short).transcribe({ samples: tone(14_000), languages: ["mk"] });
      expect(short.requests).toHaveLength(1);

      // Somebody coughs for a second in 20 quiet ones.
      const room = new FakeTranscriber([{ text: "..." }]);
      await new WhisperBatchTranscriber(room).transcribe({ samples: Int16Array.from([...tone(19_000, 0.002), ...tone(1_000)]), languages: ["mk"] });
      expect(room.requests).toHaveLength(1);
    });
  });
});
