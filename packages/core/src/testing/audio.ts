import type { Channel } from "@notetaker/protocol";
import type { AudioFrame } from "../stt.js";

/** Silent frames covering `totalMs` of audio, `frameMs` per frame. Useful as
 *  a clock for the fake engine. */
export function silence(
  totalMs: number,
  { channel = "mic", frameMs = 100, sampleRate = 16_000 }: { channel?: Channel; frameMs?: number; sampleRate?: number } = {},
): AudioFrame[] {
  const samplesPerFrame = Math.round((sampleRate * frameMs) / 1000);
  const frames: AudioFrame[] = [];
  for (let t = 0; t < totalMs; t += frameMs) {
    frames.push({ channel, sampleRate, samples: new Int16Array(samplesPerFrame) });
  }
  return frames;
}
