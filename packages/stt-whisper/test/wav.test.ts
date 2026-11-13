import { describe, expect, it } from "vitest";
import { decodeWav, encodeWav } from "../src/index.js";
import { jfk } from "./helpers.js";

describe("wav", () => {
  it("round-trips samples and sample rate", () => {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768, 1234]);
    const bytes = encodeWav(samples, 16_000);
    expect(bytes.length).toBe(44 + samples.length * 2);
    expect(decodeWav(bytes)).toEqual({ samples, sampleRate: 16_000 });
  });

  it("decodes a real file with extra chunks (LIST) before data", () => {
    const samples = jfk();
    expect(samples.length).toBeGreaterThan(16_000 * 10);
  });

  it("rejects what it can't read", () => {
    expect(() => decodeWav(new TextEncoder().encode("not a wav file at all, really"))).toThrow();

    const stereo = encodeWav(new Int16Array(4), 16_000);
    new DataView(stereo.buffer).setUint16(22, 2, true);
    expect(() => decodeWav(stereo)).toThrow();

    const noData = encodeWav(new Int16Array(0), 16_000).slice(0, 36);
    expect(() => decodeWav(noData)).toThrow();
  });
});
