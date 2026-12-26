import { describe, expect, it } from "vitest";
import { ManualClock, SequentialIds } from "@notetaker/core";
import type { VoiceBookFile } from "@notetaker/protocol";
import { VoiceBook } from "../src/main/voice-book.js";

function setup() {
  let file: VoiceBookFile | undefined;
  const book = new VoiceBook({ file: { load: async () => file, save: async (f) => void (file = f) }, clock: new ManualClock(1), ids: new SequentialIds() });
  const remember = (name: string, sessionId: string, embedding = [1, 0]) => book.remember({ name, sessionId, analyzer: "a", voice: { embedding, speechMs: 1_000 } });
  return { book, remember, file: () => file };
}

describe("VoiceBook", () => {
  it("makes a known voice better with each session, but not twice with the same one", async () => {
    const { book, remember } = setup();
    await Promise.all([remember("Ана", "s1"), remember("ана", "s2", [0, 1]), remember("Ана", "s2", [0, 1])]);
    const [ana, ...others] = await book.people();
    expect(others).toEqual([]);
    expect(ana).toMatchObject({ name: "Ана", sessionIds: ["s1", "s2"], speechMs: 2_000 });
    expect(ana!.embedding[0]).toBeCloseTo(Math.SQRT1_2);
  });

  it("deletes the voice of somebody forgotten", async () => {
    const { book, remember, file } = setup();
    await remember("Ана", "s1");
    await book.forget((await book.people())[0]!.id);
    expect(file()).toEqual({ schemaVersion: 1, people: [] });
  });
});
