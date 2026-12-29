import { describe, expect, it } from "vitest";
import { clips, errorCode, NotetakerError, transcribeRecording, type BatchClip, type BatchTranscriber, type ClipLog, type DoneClip, type RecordingSource } from "../src/index.js";
import { describeBatchTranscriberContract } from "../src/testing/index.js";

const RATE = 16_000;
/** Noise-like audio at a level, the same every time. */
function sound(ms: number, level = 0.2): Int16Array {
  const out = new Int16Array((RATE * ms) / 1000);
  for (let i = 0; i < out.length; i++) out[i] = Math.round((i % 2 === 0 ? 1 : -1) * level * 32767);
  return out;
}
const join = (...parts: Int16Array[]) => {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
async function* blocks(audio: Int16Array, size: number) {
  for (let i = 0; i < audio.length; i += size) yield audio.subarray(i, i + size);
}
async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

class FakeTranscriber implements BatchTranscriber {
  readonly id = "fake";
  readonly heard: BatchClip[] = [];
  constructor(private readonly failures: number[] = []) {}
  async transcribe(clip: BatchClip) {
    this.heard.push(clip);
    if (this.failures.includes(this.heard.length)) throw new Error("server down");
    return [{ text: `clip ${this.heard.length}`, startMs: 100, endMs: 900 }];
  }
}
class MemoryLog implements ClipLog {
  constructor(readonly done: DoneClip[] = []) {}
  load = async () => structuredClone(this.done);
  append = async (c: DoneClip) => void this.done.push(structuredClone(c));
}

describeBatchTranscriberContract("fake", {
  make: () => new FakeTranscriber(),
  makeFailing: () => new FakeTranscriber([1]),
  speech: sound(5_000),
});

describe("clips", () => {
  const audio = join(sound(24_000), sound(400, 0.001), sound(50_000));

  it("loses nothing, repeats nothing, and stays under Whisper's window", async () => {
    const out = await collect(clips(blocks(audio, 1_234)));
    // Buffer.equals: toEqual takes seconds on a million samples.
    expect(Buffer.from(join(...out.map((c) => c.samples)).buffer).equals(Buffer.from(audio.buffer))).toBe(true);
    for (const c of out) expect(c.endMs - c.startMs).toBeLessThanOrEqual(28_000);
    out.slice(1).forEach((c, i) => expect(c.startMs).toBe(out[i]!.endMs));
  });

  it("cuts in the pause, not mid-word", async () => {
    const [first] = await collect(clips(blocks(audio, 16_000)));
    expect(first!.endMs).toBeGreaterThan(24_000);
    expect(first!.endMs).toBeLessThan(24_400);
  });

  it("gives the same clips however the audio arrives", async () => {
    const times = async (size: number) => (await collect(clips(blocks(audio, size)))).map((c) => c.startMs);
    expect(await times(100)).toEqual(await times(500_000));
  });

  it("marks only true silence as silent", async () => {
    expect((await collect(clips(blocks(sound(5_000, 0), 1_000)))).map((c) => c.silent)).toEqual([true]);
    expect((await collect(clips(blocks(join(sound(4_000, 0), sound(300, 0.002)), 1_000)))).map((c) => c.silent)).toEqual([false]);
  });
});

describe("a transcriber's own clip length", () => {
  it("cuts longer clips for a transcriber that asks for them", async () => {
    const audio = sound(100_000);
    const lengths = (await collect(clips(blocks(audio, 16_000), 40_000))).map((c) => c.endMs - c.startMs);
    expect(lengths.length).toBe(3);
    expect(lengths.slice(0, 2).every((ms) => ms > 31_000 && ms <= 40_000)).toBe(true);
    expect(lengths.reduce((a, b) => a + b, 0)).toBe(100_000);

    const heard: number[] = [];
    const long: BatchTranscriber = { id: "long", maxClipMs: 40_000, transcribe: (c) => (heard.push(c.samples.length), Promise.resolve([])) };
    await transcribeRecording({ source: { parts: [{ id: "a", channel: "mic", startMs: 0, durationMs: 100_000 }], pcm: () => blocks(audio, 16_000) }, transcriber: long, log: new MemoryLog(), languages: [] });
    expect(heard.length).toBe(3);
  });

  it("passes on a failure that has a code, without trying again", async () => {
    let calls = 0;
    const refused: BatchTranscriber = { id: "refused", transcribe: () => (calls++, Promise.reject(new NotetakerError("STT_NO_CREDIT"))) };
    const run = transcribeRecording({ source: { parts: [{ id: "a", channel: "mic", startMs: 0, durationMs: 5_000 }], pcm: () => blocks(sound(5_000), 16_000) }, transcriber: refused, log: new MemoryLog(), languages: [] });
    await expect(run).rejects.toMatchObject({ code: "STT_NO_CREDIT" });
    expect(calls).toBe(1);
  });
});

describe("transcribeRecording", () => {
  const audio: Record<string, Int16Array> = { a: sound(60_000), b: sound(10_000), c: sound(10_000, 0) };
  const source: RecordingSource = {
    parts: [
      { id: "a", channel: "mic", startMs: 0, durationMs: 60_000 },
      { id: "b", channel: "system", startMs: 5_000, durationMs: 10_000 },
      { id: "c", channel: "mic", startMs: 90_000, durationMs: 10_000 },
    ],
    pcm: (p) => blocks(audio[p.id]!, 16_000),
  };

  it("leaves the mic's echo of the call out of the transcript, and keeps it in the log", async () => {
    const both: RecordingSource = {
      parts: [
        { id: "room", channel: "mic", startMs: 0, durationMs: 10_000 },
        { id: "call", channel: "system", startMs: 0, durationMs: 10_000 },
      ],
      pcm: () => blocks(sound(10_000), 16_000),
    };
    const same: BatchTranscriber = { id: "same", transcribe: () => Promise.resolve([{ text: "the same sentence on both channels", startMs: 1_000, endMs: 4_000 }]) };
    const log = new MemoryLog();
    const lines = await transcribeRecording({ source: both, transcriber: same, log, languages: [] });
    expect(lines.map((l) => l.channel)).toEqual(["system"]);
    expect(log.done.flatMap((c) => c.lines.map((l) => l.channel)).sort()).toEqual(["mic", "system"]);
  });

  it("puts every part's lines on the session's timeline, in time order", async () => {
    const t = new FakeTranscriber();
    const progress: number[] = [];
    const lines = await transcribeRecording({ source, transcriber: t, log: new MemoryLog(), languages: ["mk"], onProgress: (d, total) => progress.push(d / total) });
    expect(lines.map((l) => l.channel)).toEqual(["mic", "system", ...lines.slice(2).map(() => "mic")]);
    expect(lines[1]!.startMs).toBe(5_100);
    // The silent part costs no transcription but counts as progress.
    expect(t.heard).toHaveLength(lines.length);
    expect(progress.at(-1)).toBe(1);
    expect([...progress].sort((x, y) => x - y)).toEqual(progress);
  });

  it("continues after a crash without redoing or losing a clip", async () => {
    const whole = await transcribeRecording({ source, transcriber: new FakeTranscriber(), log: new MemoryLog(), languages: [] });
    const log = new MemoryLog();
    let n = 0;
    const stop = new Error("killed");
    await expect(
      transcribeRecording({ source, transcriber: new FakeTranscriber(), log, languages: [], beforeClip: async () => { if (++n === 3) throw stop; } }),
    ).rejects.toBe(stop);
    expect(log.done).toHaveLength(2);
    const second = new FakeTranscriber();
    const lines = await transcribeRecording({ source, transcriber: second, log, languages: [] });
    expect(second.heard).toHaveLength(whole.length - 2);
    expect(lines.map((l) => l.startMs)).toEqual(whole.map((l) => l.startMs));
  });

  it("tries a clip again, and gives up by code after three failures", async () => {
    const flaky = new FakeTranscriber([1, 2]);
    expect(await transcribeRecording({ source, transcriber: flaky, log: new MemoryLog(), languages: [] })).not.toHaveLength(0);
    const dead = new FakeTranscriber([1, 2, 3]);
    const e = await transcribeRecording({ source, transcriber: dead, log: new MemoryLog(), languages: [] }).catch((x: unknown) => x);
    expect(errorCode(e)).toBe("TRANSCRIPTION_FAILED");
  });
});
