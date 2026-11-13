import { describe, expect, it } from "vitest";
import { floatToInt16, PcmFramer } from "../src/renderer/audio/pcm.js";

describe("floatToInt16", () => {
  it("scales and clamps", () => {
    expect([...floatToInt16(Float32Array.from([0, 1, -1, 0.5, 2, -2]))]).toEqual([0, 32767, -32768, 16384, 32767, -32768]);
  });
});

describe("PcmFramer", () => {
  it("re-blocks 128-sample blocks into fixed frames, losing nothing", () => {
    const frames: Int16Array[] = [];
    const framer = new PcmFramer(1600, (f) => frames.push(f));
    const blocks = 30; // 3840 samples = 2 frames + 640
    for (let b = 0; b < blocks; b++) {
      framer.push(Float32Array.from({ length: 128 }, (_, i) => ((b * 128 + i) % 100) / 1000));
    }
    expect(frames.map((f) => f.length)).toEqual([1600, 1600]);
    framer.flush();
    expect(frames.map((f) => f.length)).toEqual([1600, 1600, 640]);
    const all = frames.flatMap((f) => [...f]);
    expect(all).toHaveLength(blocks * 128);
    expect(all[1601]).toBe(floatToInt16(Float32Array.from([(1601 % 100) / 1000]))[0]);
    framer.flush();
    expect(frames).toHaveLength(3);
  });

  it("handles a block larger than a frame", () => {
    const frames: Int16Array[] = [];
    new PcmFramer(100, (f) => frames.push(f)).push(new Float32Array(250));
    expect(frames.map((f) => f.length)).toEqual([100, 100]);
  });
});
