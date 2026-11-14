import { describe, expect, it } from "vitest";
import type { SttResult, SttStreamOptions } from "@notetaker/core";
import { describeSttEngineContract } from "@notetaker/core/testing";
import { decodeWav, WhisperStreamingEngine, commonPrefix, type TimedWord, type TranscribeRequest, type WhisperStreamingOptions } from "../src/index.js";
import { FakeTranscriber, RATE, frames, jfk, join, quiet, tone } from "./helpers.js";

describeSttEngineContract("whisper-local-streaming (fake transcriber)", {
  makeEngine: () =>
    new WhisperStreamingEngine(new FakeTranscriber([{ text: "And so", words: [{ text: "And", startMs: 0, endMs: 200 }, { text: "so.", startMs: 250, endMs: 500 }] }])),
  speech: [...frames(jfk()), ...frames(join(quiet(500), tone(1500), quiet(1500)), "system")],
});

/**
 * "Speech" whose samples carry their own position: each 10 ms bucket holds
 * 8000 + its index, loud enough for the VAD. A scripted transcriber reads a
 * clip's position back from the first bucket boundary in it.
 */
function timecode(fromMs: number, ms: number): Int16Array {
  const out = new Int16Array((ms * RATE) / 1000);
  const first = (fromMs * RATE) / 1000;
  for (let i = 0; i < out.length; i++) out[i] = 8000 + Math.floor((first + i) / 160);
  return out;
}

function clipStartMs(req: TranscribeRequest): number {
  const { samples } = decodeWav(req.wav);
  for (let k = 1; k < samples.length; k++) {
    const v = samples[k]!;
    if (v >= 8000 && v !== samples[k - 1]) return (((v - 8000) * 160 - k) * 1000) / RATE;
  }
  throw new Error("clip has no timecode");
}

/** A speaker's words on the timeline: `count` words of 300 ms with 60 ms gaps
 *  (never a pause), every 7th one ending a sentence. */
function script(fromMs: number, count: number, sentenceEvery = 7): TimedWord[] {
  return Array.from({ length: count }, (_, i) => {
    const startMs = fromMs + i * 360;
    return { text: `w${i}${(i + 1) % sentenceEvery === 0 ? "." : ""}`, startMs, endMs: startMs + 300 };
  });
}

/**
 * Behaves like Whisper at a clip's edges: a word cut by the clip's end comes
 * back garbled ("~w5"), and the last whole word within 400 ms of the end is
 * still a guess ("?w4"). Words before the clip are not heard.
 */
function scriptedWhisper(words: readonly TimedWord[]): FakeTranscriber {
  return new FakeTranscriber([
    (req) => {
      const start = clipStartMs(req);
      const end = start + req.durationMs;
      const heard: TimedWord[] = [];
      for (const w of words) {
        if (w.endMs <= start || w.startMs >= end) continue;
        const cut = w.startMs < start || w.endMs > end;
        const unsure = !cut && end - w.endMs < 400;
        const text = cut ? `~${w.text}` : unsure ? `?${w.text}` : w.text;
        heard.push({ text, startMs: w.startMs - start, endMs: Math.min(w.endMs, end) - start });
      }
      return { text: heard.map((w) => w.text).join(" "), words: heard };
    },
  ]);
}

async function run(
  transcriber: FakeTranscriber,
  audio: Int16Array,
  opts: WhisperStreamingOptions = {},
  stream: Partial<SttStreamOptions> = {},
) {
  const results: SttResult[] = [];
  const errors: Error[] = [];
  const s = await new WhisperStreamingEngine(transcriber, opts).open(
    { sampleRate: RATE, channels: ["mic"], languages: [], ...stream },
    { onResult: (r) => results.push(r), onError: (e) => errors.push(e) },
  );
  // Frames arrive over time: let passes run between them, as in the app.
  for (const f of frames(audio)) {
    s.push(f);
    await new Promise((r) => setImmediate(r));
  }
  const beforeFlush = results.length;
  await s.flush();
  await s.close();
  return { results, errors, finals: results.filter((r) => r.isFinal), beforeFlush };
}

describe("WhisperStreamingEngine", () => {
  it("finalizes every word of a long monologue once, in order, never a cut or unsure one", async () => {
    const words = script(500, 60); // 21.6 s, no pause
    const audio = join(quiet(500), timecode(500, 21_600), quiet(1500));
    const { finals, errors } = await run(scriptedWhisper(words), audio);
    expect(errors).toEqual([]);
    expect(finals.flatMap((r) => r.text.split(" "))).toEqual(words.map((w) => w.text));
    for (let i = 1; i < finals.length; i++) expect(finals[i]!.startMs).toBeGreaterThanOrEqual(finals[i - 1]!.endMs);
  });

  it("emits one final per sentence, with the sentence's time range", async () => {
    const words = script(500, 14);
    const { finals } = await run(scriptedWhisper(words), join(quiet(500), timecode(500, 5040), quiet(1500)));
    expect(finals.map((r) => r.text)).toEqual(["w0 w1 w2 w3 w4 w5 w6.", "w7 w8 w9 w10 w11 w12 w13."]);
    expect(finals[0]).toMatchObject({ startMs: 500, endMs: words[6]!.endMs });
  });

  it("shows unconfirmed words as interim text", async () => {
    const words = script(500, 14, 100);
    const { results } = await run(scriptedWhisper(words), join(quiet(500), timecode(500, 5040), quiet(1500)));
    const interims = results.filter((r) => !r.isFinal);
    expect(interims.length).toBeGreaterThan(0);
    expect(interims.some((r) => r.text.includes("?") || r.text.includes("~"))).toBe(true);
  });

  it("keeps the buffer bounded: a capped monologue is trimmed after finalized words", async () => {
    const words = script(500, 60, 1000); // no sentence ends
    const transcriber = scriptedWhisper(words);
    const { finals } = await run(transcriber, join(quiet(500), timecode(500, 21_600), quiet(1500)), { maxBufferMs: 5000, trimAtMs: 4000 });
    expect(finals.flatMap((r) => r.text.split(" "))).toEqual(words.map((w) => w.text));
    // The cap waits for a step of new audio, so a pass sees at most cap + step.
    for (const req of transcriber.requests) expect(req.durationMs).toBeLessThanOrEqual(5000 + 1000);
  });

  it("finalizes at a pause, before the stream is flushed", async () => {
    const words = script(500, 3, 100);
    const { finals, beforeFlush, results } = await run(scriptedWhisper(words), join(quiet(500), timecode(500, 1040), quiet(2000)));
    expect(finals.map((r) => r.text)).toEqual(["w0 w1 w2"]);
    expect(results.indexOf(finals[0]!)).toBeLessThan(beforeFlush);
  });

  it("does not transcribe silence", async () => {
    const transcriber = scriptedWhisper([]);
    const { results } = await run(transcriber, quiet(5000));
    expect(transcriber.requests).toEqual([]);
    expect(results).toEqual([]);
  });

  it("runs one pass at a time, so a slow transcriber gets fewer passes, not a queue", async () => {
    const words = script(500, 30);
    const transcriber = scriptedWhisper(words);
    let release!: () => void;
    transcriber.gate = new Promise((r) => (release = r));
    const s = await new WhisperStreamingEngine(transcriber).open(
      { sampleRate: RATE, channels: ["mic"], languages: [] },
      { onResult: () => undefined, onError: () => undefined },
    );
    for (const f of frames(timecode(500, 10_000))) {
      s.push(f);
      await new Promise((r) => setImmediate(r));
    }
    expect(transcriber.requests).toHaveLength(1);
    release();
    await s.flush();
    await s.close();
  });

  it("reports a failing transcriber, fatally after repeated failures", async () => {
    const fatal: boolean[] = [];
    const s = await new WhisperStreamingEngine(new FakeTranscriber([new Error("boom")]), { maxConsecutiveFailures: 2 }).open(
      { sampleRate: RATE, channels: ["mic"], languages: [] },
      { onResult: () => undefined, onError: (_, f) => fatal.push(f) },
    );
    for (const f of frames(join(timecode(0, 3000), quiet(1000)))) {
      if (fatal.includes(true)) break;
      s.push(f);
      await new Promise((r) => setImmediate(r));
    }
    await s.close();
    expect(fatal.at(-1)).toBe(true);
  });

  it("labels finals with the session's language", async () => {
    const words = script(500, 3, 100);
    const transcriber = scriptedWhisper(words);
    const { finals } = await run(transcriber, join(quiet(500), timecode(500, 1040), quiet(2000)), {}, { languages: ["mk"] });
    expect(transcriber.requests.every((r) => r.language === "mk")).toBe(true);
    expect(finals[0]?.language).toBe("mk");
  });
});

describe("commonPrefix", () => {
  const w = (...texts: string[]) => texts.map((text) => ({ text, startMs: 0, endMs: 0 }));
  it("ignores case and punctuation", () => {
    expect(commonPrefix(w("Hello,", "world", "again"), w("hello", "World.", "agian"))).toBe(2);
    expect(commonPrefix(w("a"), w())).toBe(0);
  });
});
