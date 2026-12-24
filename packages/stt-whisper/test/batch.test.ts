import { describe, expect, it } from "vitest";
import { describeBatchTranscriberContract } from "@notetaker/core/testing";
import { toLines, WhisperBatchTranscriber } from "../src/index.js";
import { FakeTranscriber, tone } from "./helpers.js";

const w = (text: string, startMs: number, endMs: number) => ({ text, startMs, endMs });
const words = [w("Добар", 200, 500), w("ден.", 500, 900), w("Почнуваме", 950, 1_500), w("сега", 1_400, 1_800), w("па", 4_000, 4_200), w("крај", 4_900, 5_600)];

describeBatchTranscriberContract("whisper", {
  make: () => new WhisperBatchTranscriber(new FakeTranscriber([{ text: "x", words }]), "large"),
  makeFailing: () => new WhisperBatchTranscriber(new FakeTranscriber([new Error("down")])),
  speech: tone(5_000),
});

describe("WhisperBatchTranscriber", () => {
  it("splits at sentences and pauses, and keeps times inside the clip", () => {
    expect(toLines(words, 5_000)).toEqual([
      { text: "Добар ден.", startMs: 200, endMs: 900 },
      { text: "Почнуваме сега", startMs: 950, endMs: 1_800 },
      { text: "па", startMs: 4_000, endMs: 4_200 },
      { text: "крај", startMs: 4_900, endMs: 5_000 },
    ]);
  });

  it("uses the session's language and the previous text", async () => {
    const fake = new FakeTranscriber([{ text: "Здраво" }]);
    const lines = await new WhisperBatchTranscriber(fake).transcribe({ samples: tone(2_000), languages: ["mk"], previousText: "Претходно" });
    expect(lines).toEqual([{ text: "Здраво", startMs: 0, endMs: 2_000, language: "mk" }]);
    expect(fake.requests[0]).toMatchObject({ language: "mk", prompt: "Претходно" });
  });

  it("returns nothing when nothing was said", async () => {
    expect(await new WhisperBatchTranscriber(new FakeTranscriber([{ text: "" }])).transcribe({ samples: tone(1_000), languages: [] })).toEqual([]);
  });
});
