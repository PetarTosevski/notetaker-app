import { describe, expect, it } from "vitest";
import { analyzeVoices, errorCode, linkVoices, speakerOf, VOICE_BLOCK_MS, type DoneBlock, type RecordingSource, type VoiceAnalyzer } from "../src/index.js";
import { describeVoiceAnalyzerContract } from "../src/testing/index.js";

const unit = (...v: number[]) => v.map((x) => x / Math.hypot(...v));
const ana = (noise = 0) => unit(1, noise, 0);
const boro = (noise = 0) => unit(noise, 1, 0);
const block = (voices: [number[], number][], turns: [number, number, number][]) => ({
  channel: "mic" as const,
  voices: voices.map(([embedding, speechMs]) => ({ embedding, speechMs })),
  turns: turns.map(([startMs, endMs, voice]) => ({ startMs, endMs, voice })),
});

describe("linkVoices", () => {
  it("recognises people across blocks, numbered by who speaks first", () => {
    const turns = linkVoices([
      block([[ana(), 9_000], [boro(), 8_000]], [[5_000, 14_000, 0], [0, 4_000, 1]]),
      block([[boro(0.2), 7_000], [ana(0.3), 6_000]], [[20_000, 27_000, 0], [30_000, 36_000, 1]]),
    ], 2);
    expect(turns.map((t) => t.speaker)).toEqual([1, 2, 1, 2]);
  });

  it("does not let a fragment take a person's place", () => {
    // The fragment sounds like nobody; Ana and Boro must stay apart.
    const turns = linkVoices([block([[ana(), 9_000], [boro(0.5), 8_000], [unit(0.1, 0, 1), 300]], [[0, 9_000, 0], [10_000, 18_000, 1], [19_000, 19_300, 2]])], 2);
    expect(turns.map((t) => t.speaker)).toEqual([1, 2, 1]);
  });

  it("estimates the number of people when it isn't given", () => {
    const blocks = [block([[ana(), 9_000], [ana(0.2), 9_000], [boro(), 9_000]], [[0, 1, 0], [2, 3, 1], [4, 5, 2]])];
    expect(linkVoices(blocks).map((t) => t.speaker)).toEqual([1, 1, 2]);
    expect(linkVoices(blocks, 1).map((t) => t.speaker)).toEqual([1, 1, 1]);
  });

  it("copes with more people expected than voices found, and with silence", () => {
    expect(linkVoices([block([[ana(), 500]], [[0, 500, 0]])], 5).map((t) => t.speaker)).toEqual([1]);
    expect(linkVoices([block([], [])], 3)).toEqual([]);
  });
});

describe("speakerOf", () => {
  const turns = [
    { channel: "mic" as const, startMs: 0, endMs: 1_000, speaker: 1 },
    { channel: "mic" as const, startMs: 1_000, endMs: 4_000, speaker: 2 },
    { channel: "system" as const, startMs: 0, endMs: 9_000, speaker: 3 },
  ];
  const at = (startMs: number, endMs: number) => speakerOf({ channel: "mic", startMs, endMs }, turns);
  it("is who talks most during the line, on the same channel", () => {
    expect(at(500, 3_000)).toBe(2);
    expect(at(0, 1_500)).toBe(1);
  });
  it("is the nearest turn when nobody was detected, but not a far one", () => {
    expect(at(4_300, 4_800)).toBe(2);
    expect(at(6_000, 7_000)).toBeUndefined();
  });
});

const analyzer = (fail?: number): VoiceAnalyzer & { calls: number } => ({
  id: "fake",
  calls: 0,
  async analyze(samples) {
    if (++this.calls === fail) throw new Error("crash");
    return samples[0] === 0 ? { voices: [], turns: [] } : { voices: [{ embedding: [1, 0], speechMs: 800 }], turns: [{ startMs: 100, endMs: 900, voice: 0 }] };
  },
});
describeVoiceAnalyzerContract("fake", { make: () => analyzer(), speech: new Int16Array(16_000).fill(1) });

describe("analyzeVoices", () => {
  const minute = new Int16Array(16_000 * 60).fill(1);
  const source: RecordingSource = {
    parts: [{ id: "a", channel: "mic", startMs: 0, durationMs: 25 * 60_000 }, { id: "b", channel: "mic", startMs: 2_000_000, durationMs: 60_000 }],
    async *pcm(p) {
      for (let i = 0; i < p.durationMs / 60_000; i++) yield minute;
    },
  };
  it("works in blocks on the session's timeline, and continues after a failure", async () => {
    const done: DoneBlock[] = [];
    const log = { load: async () => [...done], append: async (b: DoneBlock) => void done.push(b) };
    const e = await analyzeVoices({ source, analyzer: analyzer(3), log }).catch((x: unknown) => x);
    expect(errorCode(e)).toBe("SPEAKERS_FAILED");
    expect(done).toHaveLength(2);
    const second = analyzer();
    const progress: number[] = [];
    const blocks = await analyzeVoices({ source, analyzer: second, log, onProgress: (d, t) => progress.push(d / t) });
    expect(second.calls).toBe(2);
    expect(blocks.map((b) => b.startMs)).toEqual([0, VOICE_BLOCK_MS, 2 * VOICE_BLOCK_MS, 0]);
    expect(blocks[3]!.turns).toEqual([{ startMs: 2_000_100, endMs: 2_000_900, voice: 0 }]);
    expect(progress.at(-1)).toBe(1);
  });
});
