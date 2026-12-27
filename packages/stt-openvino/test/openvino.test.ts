import { afterEach, describe, expect, it, vi } from "vitest";
import { describeBatchTranscriberContract } from "@notetaker/core/testing";
import { encodeWav, WhisperBatchTranscriber } from "@notetaker/stt-whisper";
import { endsInLoop, openPipeline, OpenVinoTranscriber, type Listen, type OpenVinoGenAi, type OpenVinoWorker } from "../src/index.js";

const RATE = 16_000;
const speech = new Int16Array(RATE * 24).fill(3_000);
type Word = [word: string, startTs: number, endTs: number, tokens?: number];
const said = (...words: Word[]) => words;

/** openvino-genai, scripted: one list of words per call. */
function fakeGenAi(...calls: Word[][]) {
  const seen: { seconds: number; config: Record<string, unknown>}[] = [];
  const ov: OpenVinoGenAi = {
    WhisperPipeline: () =>
      Promise.resolve({
        generate: (samples, { generationConfig }) => {
          const words = calls[Math.min(seen.length, calls.length - 1)]!;
          seen.push({ seconds: samples.length / RATE, config: generationConfig });
          return Promise.resolve({ texts: [words.map((w) => w[0]).join("")], words: words.map(([word, startTs, endTs, tokens = 1]) => ({ word, startTs, endTs, tokenIds: new BigInt64Array(tokens) })) });
        },
      }),
  };
  return { ov, seen };
}
const open = (ov: OpenVinoGenAi) => openPipeline(ov, { model: "m", device: "GPU", cacheDir: "c" });

/** A worker in this process. */
function localWorker(listen: Promise<Listen>) {
  let reply: (m: unknown) => void = () => undefined;
  let exit: (code: number) => void = () => undefined;
  const worker: OpenVinoWorker = {
    post: ({ id, samples, language, prompt }) =>
      void listen.then((l) => l(samples, language, prompt)).then((result) => reply({ id, result }), (e: unknown) => reply({ id, error: String(e) })),
    onMessage: (l) => (reply = l),
    onExit: (l) => (exit = l),
    kill: () => exit(0),
  };
  return { worker, crash: () => exit(139) };
}
const hello = said(["Добар", 0.2, 0.5], [" ден", 0.5, 0.9], [" на", 1, 1.2], [" сите", 1.2, 1.9]);
const laugh = said(["смешно", 0, 1], ...Array.from({ length: 200 }, (_, i): Word => [" ха", 1 + i / 20, 1 + (i + 1) / 20]));

describeBatchTranscriberContract("whisper on OpenVINO (scripted)", {
  make: () => new WhisperBatchTranscriber(new OpenVinoTranscriber(localWorker(open(fakeGenAi(hello).ov)).worker, 5_000), "m"),
  makeFailing: () => new WhisperBatchTranscriber(new OpenVinoTranscriber(localWorker(Promise.reject(new Error("no GPU"))).worker, 5_000), "m"),
  speech,
});

afterEach(() => void vi.useRealTimers());

describe("openPipeline", () => {
  it("asks for the language, word times and the hint", async () => {
    const { ov, seen } = fakeGenAi(hello);
    const heard = await (await open(ov))(speech, "mk", "Мирјана.");
    expect(heard.text).toBe("Добар ден на сите");
    expect(seen[0]!.config).toMatchObject({ language: "<|mk|>", word_timestamps: true, initial_prompt: "Мирјана." });
  });

  it("hears a clip that ends in a loop again, in halves", async () => {
    const { ov, seen } = fakeGenAi(laugh, hello, said(["крај", 1, 2]));
    const heard = await (await open(ov))(speech, "mk");
    expect(seen.map((s) => s.seconds)).toEqual([24, 12, 12]);
    expect(heard.text).toBe("Добар ден на сите крај");
    expect(heard.words.at(-1)).toEqual({ word: " крај", start: 13, end: 14 });
  });

  it("hears a clip again in halves when the text was cut off", async () => {
    const { ov, seen } = fakeGenAi(said(["многу", 0, 1, 200], [" збор", 1, 2, 148]), hello, said(["крај", 1, 2]));
    expect((await (await open(ov))(speech, "mk")).text).toBe("Добар ден на сите крај");
    expect(seen.map((s) => s.config.max_new_tokens)).toEqual([348, 204, 204]);
  });

  it("keeps one of the repeated words when a short piece still loops", async () => {
    const { ov, seen } = fakeGenAi(laugh, laugh, laugh, hello, laugh, hello);
    const heard = await (await open(ov))(speech, "mk");
    expect(seen.map((s) => s.seconds)).toEqual([24, 12, 6, 6, 12, 6, 6].slice(0, seen.length));
    expect(heard.text).toMatch(/^смешно ха Добар ден/);
    expect(heard.text).not.toMatch(/ха ха/);
  });

  it("shortens one endless word", async () => {
    const { ov } = fakeGenAi(said(["мајка", 0, 1], ["а".repeat(60), 1, 9]));
    const heard = await (await open(ov))(new Int16Array(RATE * 5), "mk");
    expect(heard.text.length).toBeLessThan(12);
  });

  it("knows a loop from ordinary speech", () => {
    expect(endsInLoop("ха ха ха ха ха")).toBe(false);
    expect(endsInLoop(`тоа ${"ха ".repeat(9)}х`)).toBe(true);
    expect(endsInLoop("дека полека да дека полека полека this is starting")).toBe(false);
  });
});

describe("OpenVinoTranscriber", () => {
  const wav = encodeWav(speech, RATE);
  const req = { wav, durationMs: 24_000, language: "mk" };

  it("joins tokens into words with times in ms", async () => {
    const t = new OpenVinoTranscriber(localWorker(open(fakeGenAi(said(["До", 0, 0.2], ["бар", 0.2, 0.5], [" ден", 0.5, 0.9])).ov)).worker, 5_000);
    expect(await t.transcribe(req)).toMatchObject({ text: "Добар ден", language: "mk", words: [{ text: "Добар", startMs: 0, endMs: 500 }, { text: "ден", startMs: 500, endMs: 900 }] });
  });

  it("rejects when the worker dies, also for later clips", async () => {
    const { worker, crash } = localWorker(open(fakeGenAi(hello).ov));
    worker.post = () => undefined;
    const t = new OpenVinoTranscriber(worker, 5_000);
    const pending = t.transcribe(req);
    crash();
    await expect(pending).rejects.toThrow("139");
    await expect(t.transcribe(req)).rejects.toThrow("139");
  });

  it("gives up on a hung GPU and kills the worker", async () => {
    vi.useFakeTimers();
    const { worker } = localWorker(open(fakeGenAi(hello).ov));
    worker.post = () => undefined;
    const kill = vi.spyOn(worker, "kill");
    const pending = new OpenVinoTranscriber(worker, 5_000).transcribe(req);
    const failed = expect(pending).rejects.toThrow("5000 ms");
    await vi.advanceTimersByTimeAsync(5_000);
    await failed;
    expect(kill).toHaveBeenCalled();
  });
});
