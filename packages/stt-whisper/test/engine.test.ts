import { describe, expect, it } from "vitest";
import { errorCode, type SttResult, type SttStreamOptions } from "@notetaker/core";
import { describeSttEngineContract } from "@notetaker/core/testing";
import { decodeWav, WhisperEngine, type WhisperEngineOptions } from "../src/index.js";
import { FakeTranscriber, frames, jfk, join, quiet, tone } from "./helpers.js";

describeSttEngineContract("whisper-local (fake transcriber)", {
  makeEngine: () => new WhisperEngine(new FakeTranscriber([{ text: "And so my fellow Americans" }])),
  speech: [...frames(jfk()), ...frames(join(quiet(500), tone(1500), quiet(1500)), "system")],
});

async function open(
  transcriber: FakeTranscriber,
  opts: WhisperEngineOptions = {},
  stream: Partial<SttStreamOptions> = {},
) {
  const results: SttResult[] = [];
  const errors: { error: Error; fatal: boolean }[] = [];
  const s = await new WhisperEngine(transcriber, opts).open(
    { sampleRate: 16_000, channels: ["mic"], languages: [], ...stream },
    { onResult: (r) => results.push(r), onError: (error, fatal) => errors.push({ error, fatal }) },
  );
  return { s, results, errors };
}

const twoSentences = () => join(quiet(300), tone(1000), quiet(1000), tone(1000), quiet(1000));

describe("WhisperEngine", () => {
  it("lists Whisper's two-letter language codes, so sessions can refuse others", () => {
    const { languages } = new WhisperEngine(new FakeTranscriber([]));
    expect(languages).toContain("mk");
    expect(languages).toContain("en");
    expect(languages).not.toContain("eng");
  });

  it("transcribes each utterance as a WAV clip and emits finals in order", async () => {
    const t = new FakeTranscriber([{ text: "one" }, { text: "two" }]);
    const { s, results, errors } = await open(t);
    for (const f of frames(twoSentences())) s.push(f);
    await s.flush();

    expect(errors).toEqual([]);
    expect(results.map((r) => [r.text, r.isFinal])).toEqual([["one", true], ["two", true]]);
    expect(results[0]!.endMs).toBeLessThan(results[1]!.startMs);
    const clip = decodeWav(t.requests[0]!.wav);
    expect(clip.sampleRate).toBe(16_000);
    expect(t.requests[0]!.durationMs).toBe(results[0]!.endMs - results[0]!.startMs);
  });

  it("sends recent text of the same channel as the prompt", async () => {
    const t = new FakeTranscriber([{ text: "first sentence" }, { text: "second" }]);
    const { s } = await open(t, { promptChars: 10 });
    for (const f of frames(twoSentences())) s.push(f);
    await s.flush();
    expect(t.requests[0]!.prompt).toBeUndefined();
    expect(t.requests[1]!.prompt).toBe("t sentence");
  });

  it("emits empty finals but keeps them out of the prompt", async () => {
    const t = new FakeTranscriber([{ text: "" }, { text: "after" }]);
    const { s, results } = await open(t);
    for (const f of frames(twoSentences())) s.push(f);
    await s.flush();
    expect(results.map((r) => r.text)).toEqual(["", "after"]);
    expect(t.requests[1]!.prompt).toBeUndefined();
  });

  it("forces a single session language", async () => {
    const t = new FakeTranscriber();
    const { s, results } = await open(t, {}, { languages: ["mk"] });
    for (const f of frames(twoSentences())) s.push(f);
    await s.flush();
    expect(t.requests.every((r) => r.language === "mk")).toBe(true);
    expect(results[0]!.language).toBe("mk");
  });

  it("re-transcribes as a listed language when Whisper detects another", async () => {
    const t = new FakeTranscriber([
      (req) => (req.language === "auto" ? { text: "wrong", language: "sr", languageProbabilities: { sr: 0.7, mk: 0.2, en: 0.1 } } : { text: "право" }),
    ]);
    const { s, results } = await open(t, {}, { languages: ["en", "mk"] });
    for (const f of frames(join(tone(1000), quiet(1000)))) s.push(f);
    await s.flush();
    expect(t.requests.map((r) => r.language)).toEqual(["auto", "mk"]);
    expect(results).toMatchObject([{ text: "право", language: "mk", isFinal: true }]);
  });

  it("reports the detected language in auto mode", async () => {
    const { s, results } = await open(new FakeTranscriber([{ text: "hallo", language: "de" }]));
    for (const f of frames(join(tone(1000), quiet(1000)))) s.push(f);
    await s.flush();
    expect(results[0]!.language).toBe("de");
  });

  it("emits interim results while a sentence is in progress", async () => {
    const t = new FakeTranscriber([{ text: "partial" }]);
    const { s, results } = await open(t, { interimMs: 500 });
    for (const f of frames(tone(2000))) {
      s.push(f);
      await Promise.resolve(); // let a queued interim run, as real time would
      await new Promise((r) => setImmediate(r));
    }
    await s.flush();
    const interims = results.filter((r) => !r.isFinal);
    expect(interims.length).toBeGreaterThanOrEqual(1);
    expect(results.at(-1)!.isFinal).toBe(true);
  });

  it("never emits an interim after the final of its sentence", async () => {
    let release!: () => void;
    const t = new FakeTranscriber([{ text: "interim" }, { text: "final" }]);
    t.gate = new Promise((r) => (release = r));
    const { s, results } = await open(t, { interimMs: 300 });
    for (const f of frames(join(tone(1000), quiet(1000)))) s.push(f);
    const flushed = s.flush();
    release();
    await flushed;
    // Only one interim was queued (the transcriber was busy), and it ran first.
    expect(results.map((r) => [r.text, r.isFinal])).toEqual([["interim", false], ["final", true]]);
    expect(results[0]!.startMs).toBe(results[1]!.startMs);
  });

  it("keeps channels apart", async () => {
    const t = new FakeTranscriber([(req) => ({ text: `${req.durationMs > 1500 ? "long" : "short"}` })]);
    const { s, results } = await open(t, {}, { channels: ["mic", "system"] });
    for (const f of frames(join(tone(1000), quiet(1000)), "mic")) s.push(f);
    for (const f of frames(join(tone(2000), quiet(1000)), "system")) s.push(f);
    await s.flush();
    expect(results.map((r) => [r.channel, r.text]).sort()).toEqual([["mic", "short"], ["system", "long"]]);
  });

  it("rejects audio for a channel it wasn't opened with", async () => {
    const { s } = await open(new FakeTranscriber());
    let code;
    try {
      s.push(frames(tone(100), "system")[0]!);
    } catch (e) {
      code = errorCode(e);
    }
    expect(code).toBe("STT_BAD_CHANNEL");
  });

  it("reports a failed clip, recovers, and becomes fatal after repeated failures", async () => {
    const t = new FakeTranscriber([new Error("boom"), { text: "ok" }, new Error("1"), new Error("2")]);
    const { s, results, errors } = await open(t, { maxConsecutiveFailures: 2 });
    const sentence = join(tone(800), quiet(1000));
    for (const f of frames(join(sentence, sentence, sentence, sentence))) s.push(f);
    await s.flush();

    expect(errors.map((e) => [errorCode(e.error), e.fatal])).toEqual([
      ["STT_STREAM_FAILED", false],
      ["STT_STREAM_FAILED", false],
      ["STT_STREAM_FAILED", true],
    ]);
    expect((errors[0]!.error.cause as Error).message).toBe("boom");
    expect(results.map((r) => r.text)).toEqual(["ok"]);
    expect(() => s.push(frames(tone(100))[0]!)).toThrow();
  });

  it("emits nothing for work still queued at close", async () => {
    let release!: () => void;
    const t = new FakeTranscriber([new Error("late")]);
    t.gate = new Promise((r) => (release = r));
    const { s, results, errors } = await open(t);
    for (const f of frames(join(tone(1000), quiet(1000)))) s.push(f);
    const closed = s.close();
    release();
    await closed;
    expect(results).toEqual([]);
    expect(errors).toEqual([]);
  });
});
