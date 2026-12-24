import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { linkVoices, type BlockVoices, type DoneBlock } from "@notetaker/core";
import { describeVoiceAnalyzerContract } from "@notetaker/core/testing";
import { makeSherpaAnalyzer, SherpaVoiceAnalyzer, type Sherpa, type VoiceWorker, type WorkerRequest } from "../src/index.js";

/** A worker in this process, answering with `run`. */
function localWorker(run: (samples: Int16Array) => BlockVoices) {
  let reply: (m: unknown) => void = () => undefined;
  let exit: (code: number) => void = () => undefined;
  const worker: VoiceWorker = {
    post: ({ id, samples }: WorkerRequest) =>
      queueMicrotask(() => {
        try {
          reply({ id, result: run(samples) });
        } catch (e) {
          reply({ id, error: String(e) });
        }
      }),
    onMessage: (l) => (reply = l),
    onExit: (l) => (exit = l),
    kill: () => exit(0),
  };
  return { worker, crash: () => exit(139) };
}

const loud = new Int16Array(16_000 * 5).fill(3_000);
/** sherpa-onnx, scripted: two voices, one of them running past the end. */
const fakeSherpa: Sherpa = {
  OfflineSpeakerDiarization: class {
    process = (s: Float32Array) => (s[0] === 0 ? [] : [{ start: 3, end: 5.2, speaker: 7 }, { start: 0.1, end: 2.5, speaker: 2 }]);
  },
  SpeakerEmbeddingExtractor: class {
    private n = 0;
    createStream = () => ({ acceptWaveform: () => undefined, inputFinished: () => undefined });
    compute = () => Float32Array.from(this.n++ === 0 ? [3, 4] : [0, 2]);
  },
};
const scripted = () => makeSherpaAnalyzer(fakeSherpa, { segmentation: "s", embedding: "e" }, 1);

describeVoiceAnalyzerContract("sherpa (scripted)", { make: () => new SherpaVoiceAnalyzer(localWorker(scripted()).worker), speech: loud });

describe("SherpaVoiceAnalyzer", () => {
  it("reports each voice with its own turns, in time order", () => {
    const { voices, turns } = scripted()(loud);
    expect(voices.map((v) => v.speechMs)).toEqual([2_000, 2_400]);
    expect(turns).toEqual([{ startMs: 100, endMs: 2_500, voice: 1 }, { startMs: 3_000, endMs: 5_000, voice: 0 }]);
  });

  it("rejects when the worker fails or dies, also for later blocks", async () => {
    const failing = new SherpaVoiceAnalyzer(localWorker(() => { throw new Error("bad model"); }).worker);
    await expect(failing.analyze(loud)).rejects.toThrow("bad model");
    const { worker, crash } = localWorker(scripted());
    worker.post = () => undefined;
    const dying = new SherpaVoiceAnalyzer(worker);
    const pending = dying.analyze(loud);
    crash();
    await expect(pending).rejects.toThrow("139");
    await expect(dying.analyze(loud)).rejects.toThrow("139");
  });
});

// Real models, when they are there: SHERPA_TEST_DIR holds seg.onnx,
// titanet.onnx and four.wav (sherpa-onnx's 0-four-speakers-zh.wav).
const dir = process.env.SHERPA_TEST_DIR ?? "";
describe.skipIf(!existsSync(join(dir, "seg.onnx")))("with the real models", () => {
  it("recognises the same four people across blocks", { timeout: 100_000 }, () => {
    const analyze = makeSherpaAnalyzer(createRequire(import.meta.url)("sherpa-onnx-node") as Sherpa, { segmentation: join(dir, "seg.onnx"), embedding: join(dir, "titanet.onnx") }, 6);
    const wav = readFileSync(join(dir, "four.wav"));
    const all = new Int16Array(new Uint8Array(wav.subarray(44)).buffer);
    const link = (blocks: number) => {
      const size = Math.ceil(all.length / blocks);
      const done = Array.from({ length: blocks }, (_, i): Pick<DoneBlock, "channel" | "voices" | "turns"> => {
        const { voices, turns } = analyze(all.slice(i * size, (i + 1) * size));
        const at = Math.round((i * size) / 16);
        return { channel: "mic", voices, turns: turns.map((t) => ({ ...t, startMs: t.startMs + at, endMs: t.endMs + at })) };
      });
      const grid = new Uint8Array(Math.ceil(all.length / 160));
      for (const t of linkVoices(done, 4)) grid.fill(t.speaker, Math.floor(t.startMs / 10), Math.floor(t.endMs / 10));
      return grid;
    };
    const whole = link(1);
    expect(new Set(whole.filter((x) => x > 0)).size).toBe(4);
    const speech = whole.filter((x) => x > 0).length;
    for (const blocks of [2, 3]) {
      const split = link(blocks);
      const agree = whole.filter((x, i) => x > 0 && split[i] === x).length / speech;
      console.log(`${blocks} blocks: ${(agree * 100).toFixed(1)}% agree with one`);
      expect(agree).toBeGreaterThan(0.9);
    }
  });
});
