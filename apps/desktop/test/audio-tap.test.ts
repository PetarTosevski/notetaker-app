import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decodeWav } from "@notetaker/stt-whisper";
import { WavFileTap } from "../src/main/audio-tap.js";

let dir: string;
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function setup() {
  dir = await mkdtemp(join(tmpdir(), "tap-"));
  const warnings: string[] = [];
  return { tap: new WavFileTap((id) => join(dir, id), (m) => warnings.push(m)), warnings };
}

const chunk = (channel: "mic" | "system", ...values: number[]) => ({ channel, sampleRate: 16_000, samples: Int16Array.from(values) });

async function wav(sessionId: string, channel: string) {
  return decodeWav(new Uint8Array(await readFile(join(dir, sessionId, `audio-${channel}.wav`))));
}

describe("WavFileTap", () => {
  it("writes each channel of a session to its own playable WAV", async () => {
    const { tap, warnings } = await setup();
    tap.push("ses_1", chunk("mic", 1, -2));
    tap.push("ses_1", chunk("system", 7));
    tap.push("ses_1", chunk("mic", 3, 32767, -32768));
    await tap.close();

    const mic = await wav("ses_1", "mic");
    expect(mic.sampleRate).toBe(16_000);
    expect([...mic.samples]).toEqual([1, -2, 3, 32767, -32768]);
    expect([...(await wav("ses_1", "system")).samples]).toEqual([7]);
    expect(warnings).toEqual([]);
  });

  it("finishes the previous session's files when a new session starts", async () => {
    const { tap } = await setup();
    tap.push("ses_1", chunk("mic", 1));
    tap.push("ses_2", chunk("mic", 2, 3));
    await tap.close();
    expect([...(await wav("ses_1", "mic")).samples]).toEqual([1]);
    expect([...(await wav("ses_2", "mic")).samples]).toEqual([2, 3]);
  });

  it("logs a failed write instead of throwing, and closing twice is harmless", async () => {
    dir = await mkdtemp(join(tmpdir(), "tap-"));
    const warnings: string[] = [];
    const tap = new WavFileTap((id) => join(dir, "\0bad", id), (m) => warnings.push(m));
    tap.push("ses_1", chunk("mic", 1));
    await tap.close();
    await tap.close();
    expect(warnings.length).toBeGreaterThan(0);
  });
});
