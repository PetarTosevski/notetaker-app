import { describe, expect, it } from "vitest";
import type { RecordingChunk } from "@notetaker/protocol";
import { ChunkSender } from "../src/renderer/audio/chunk-sender.js";
import type { RecordingResult } from "../src/shared/bridge.js";

const chunk = (seq: number): RecordingChunk => ({ sessionId: "s", channel: "mic", partId: "p", seq, startedAt: 0, data: new Uint8Array(10), last: false });

function setup(answers: RecordingResult[]) {
  const sent: number[] = [];
  const saving: boolean[] = [];
  const saved: number[] = [];
  const sender = new ChunkSender({
    send: async (c) => {
      sent.push(c.seq);
      return answers.shift() ?? { ok: true };
    },
    onSaving: (ok) => saving.push(ok),
    onSaved: (n) => saved.push(n),
    delay: (ms) => (ms === 2_000 ? Promise.resolve() : new Promise(() => undefined)),
  });
  return { sender, sent, saving, saved };
}

describe("ChunkSender", () => {
  it("sends chunks in order, whatever order they become ready in", async () => {
    const { sender, sent, saved, saving } = setup([]);
    let ready!: (c: RecordingChunk) => void;
    sender.push(new Promise((r) => (ready = r)));
    sender.push(Promise.resolve(chunk(1)));
    ready(chunk(0));
    await sender.drained(60_000);
    expect(sent).toEqual([0, 1]);
    expect(saved).toEqual([10, 20]);
    expect(saving).toEqual([]);
  });

  it("repeats a chunk that couldn't be written, and reports the problem once", async () => {
    const full: RecordingResult = { ok: false, code: "RECORDING_WRITE_FAILED", message: "" };
    const { sender, sent, saving } = setup([full, full]);
    sender.push(Promise.resolve(chunk(0)));
    sender.push(Promise.resolve(chunk(1)));
    await sender.drained(60_000);
    expect(sent).toEqual([0, 0, 0, 1]);
    expect(saving).toEqual([false, true]);
  });

  it("gives up on a chunk that will never be accepted", async () => {
    const { sender, sent, saving } = setup([{ ok: false, code: "SESSION_NOT_RECORDING", message: "" }]);
    sender.push(Promise.resolve(chunk(0)));
    await sender.drained(60_000);
    expect(sent).toEqual([0]);
    expect(saving).toEqual([false]);
  });
});
