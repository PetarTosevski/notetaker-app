import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Session } from "@notetaker/protocol";
import { FileSessionStore } from "../src/main/file-session-store.js";
import { completeParts, recordingSource } from "../src/main/recording-source.js";
import { RecordingStore } from "../src/main/recording-store.js";
import { TrimService } from "../src/main/trim-service.js";
import { finalizeWebm } from "../src/main/webm.js";
import { clockTime, offsetAt } from "../src/renderer/transcript-state.js";
import { liveWebm } from "./webm-fixture.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "trim-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const session: Session = { id: "ses_1", title: "", profile: "meeting", status: "done", channels: ["mic"], sttEngine: "none", languages: [], createdAt: 1_000, startedAt: 1_000 };
/** Decodes the fixture to samples that count up in ms, slice by slice. */
let decoded = 0;
const decode = async (webm: Buffer) => {
  decoded++;
  const ms = finalizeWebm(webm)!.durationMs;
  return Int16Array.from({ length: ms * 16 }, (_, i) => Math.floor(i / 16_000));
};

async function setup(over: Partial<Session> = {}) {
  const store = new FileSessionStore(root);
  await store.putSession({ ...session, ...over });
  const recordings = new RecordingStore(root);
  const chunk = { sessionId: "ses_1", channel: "mic" as const, seq: 0, last: true };
  await recordings.write({ ...chunk, partId: "a", startedAt: 1_000, data: liveWebm(300_000) });
  await recordings.write({ ...chunk, partId: "b", startedAt: 601_000, data: liveWebm(60_000) });
  let busy = false;
  const service = new TrimService({ store, recordings, decode, isBusy: () => busy });
  return { recordings, service, setBusy: () => (busy = true) };
}

describe("a trimmed recording", () => {
  it("yields exactly the chosen stretch, on the session's timeline", async () => {
    const { recordings } = await setup();
    const parts = completeParts(await recordings.get("ses_1"));
    const path = (p: (typeof parts)[number]) => recordings.path("ses_1", p);
    const s = recordingSource(session, parts, path, decode, { startMs: 130_000, endMs: 250_000 });
    expect(s.parts).toEqual([{ id: "a", channel: "mic", startMs: 130_000, durationMs: 120_000 }]);
    decoded = 0;
    const audio: number[] = [];
    let samples = 0;
    for await (const block of s.pcm(s.parts[0]!)) {
      samples += block.length;
      if (block.length > 0) audio.push(block[0]!, block.at(-1)!);
    }
    expect(samples).toBe(120_000 * 16);
    // From 10 s into the slice at 2:00, to 10 s into the one at 4:00.
    expect(audio).toEqual([10, 119, 0, 9]);
    expect(decoded).toBe(2);
    // A stretch over a pause takes a piece of both parts.
    expect(recordingSource(session, parts, path, decode, { startMs: 290_000, endMs: 610_000 }).parts).toMatchObject([
      { id: "a", startMs: 290_000, durationMs: 10_000 },
      { id: "b", startMs: 600_000, durationMs: 10_000 },
    ]);
  });
});

describe("TrimService", () => {
  const trim = { startMs: 0, endMs: 200_000 };
  it("sets and clears the stretch without touching the audio", async () => {
    const { recordings, service } = await setup();
    const file = join(root, "ses_1", "mic-001.webm");
    const before = await readFile(file);
    expect(await service.handle({ type: "recording.trim", sessionId: "ses_1", trim })).toMatchObject({ ok: true, trim });
    expect(await recordings.trim("ses_1")).toEqual(trim);
    expect(await recordings.get("ses_1")).toHaveLength(2);
    expect((await readFile(file)).equals(before)).toBe(true);
    await service.handle({ type: "recording.trim", sessionId: "ses_1", trim: null });
    expect(await recordings.trim("ses_1")).toBeNull();
  });

  it("listens once, uses the recommendation, and never overrules the user", async () => {
    const { recordings, service } = await setup();
    const ask = () => service.handle({ type: "recording.trimOptions", sessionId: "ses_1" });
    decoded = 0;
    const [decided, asked] = await Promise.all([service.decide("ses_1"), ask()]);
    const slices = decoded;
    expect(slices).toBeGreaterThan(0);
    expect(asked).toMatchObject({ ok: true, trim: decided });
    expect(asked.ok && asked.options.filter((o) => o.recommended)).toHaveLength(1);
    await recordings.setTrim("ses_1", trim);
    expect(await ask()).toMatchObject({ ok: true, trim });
    expect(await service.decide("ses_1")).toEqual(trim);
    expect(decoded).toBe(slices);
  });

  it("keeps a choice made while it was listening, or before it ever did", async () => {
    const { recordings, service } = await setup();
    const deciding = service.decide("ses_1");
    await recordings.setTrim("ses_1", trim);
    expect(await deciding).toEqual(trim);
    await recordings.setTrimOptions("ses_1", [{ trim: null, audioMs: 1, recommended: true }]);
    expect(await recordings.trim("ses_1")).toEqual(trim);
  });

  it("refuses by code while a job runs, after transcription, and without a recording", async () => {
    const { service, setBusy, recordings } = await setup({ sttEngine: "whisper-local" });
    expect(await service.handle({ type: "recording.trim", sessionId: "ses_1", trim })).toMatchObject({ ok: false, code: "TRANSCRIPTION_EXISTS" });
    expect(await service.handle({ type: "recording.trim", sessionId: "nope", trim })).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });
    await expect(recordings.setTrim("nope", trim)).rejects.toMatchObject({ code: "RECORDING_NOT_FOUND" });
    setBusy();
    expect(await service.handle({ type: "recording.trimOptions", sessionId: "ses_1" })).toMatchObject({ ok: false, code: "TRANSCRIPTION_BUSY" });
  });
});

describe("clock times", () => {
  const start = new Date(2026, 11, 24, 20, 21, 46).getTime();
  it("show a session's moments as the time of day, and read them back past midnight", () => {
    expect(clockTime(start, 0)).toBe("20:21");
    expect(clockTime(start, 14_738_000)).toBe("00:27");
    expect(clockTime(start, offsetAt(start, "00:24")!)).toBe("00:24");
    expect(offsetAt(start, "20:21")).toBe(0);
    expect(offsetAt(start, "9:55")).toBeGreaterThan(13 * 3_600_000);
    for (const bad of ["", "24:00", "12:60", "4:05:38"]) expect(offsetAt(start, bad)).toBeUndefined();
  });
});
