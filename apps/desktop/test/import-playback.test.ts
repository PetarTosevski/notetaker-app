import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ManualClock, SequentialIds } from "@notetaker/core";
import type { RecordingPart } from "@notetaker/protocol";
import { FileSessionStore } from "../src/main/file-session-store.js";
import { ImportService } from "../src/main/import-service.js";
import { serveRecording } from "../src/main/recording-protocol.js";
import { RecordingStore } from "../src/main/recording-store.js";
import { lineAt, nextPart, nextSpeed, positionAt, recordedMs, sessionTime, speakerAt, speedLabel, stripMarks } from "../src/renderer/playback.js";
import { recordingUrl } from "../src/shared/bridge.js";
import { liveWebm } from "./webm-fixture.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "import-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

function setup() {
  const store = new FileSessionStore(root);
  const recordings = new RecordingStore(root);
  const service = new ImportService({ store, recordings, clock: new ManualClock(900_000), ids: new SequentialIds(), hasProfile: (id) => id === "meeting" });
  return { store, recordings, service };
}
const start = { type: "import.start", title: "Phone", profile: "meeting", languages: ["mk"], recordedAt: 100_000 };
const chunk = { sessionId: "ses_1", channel: "mic" as const, partId: "p1", seq: 0, startedAt: 100_000, data: liveWebm(60_000), last: true };

describe("ImportService", () => {
  it("makes a session like a recorded one", async () => {
    const { store, recordings, service } = setup();
    expect(await service.handle(start)).toMatchObject({ ok: true, session: { id: "ses_1", sttEngine: "none", startedAt: 100_000 } });
    expect(await service.handle(start)).toMatchObject({ ok: false, code: "IMPORT_BUSY" });
    expect(await service.chunk(chunk)).toEqual({ ok: true });
    expect(await service.handle({ type: "import.finish", sessionId: "ses_1", complete: true })).toMatchObject({ ok: true });
    expect((await store.get("ses_1"))?.session).toMatchObject({ title: "Phone", status: "done", endedAt: 160_000, languages: ["mk"] });
    expect(await recordings.get("ses_1")).toMatchObject([{ status: "ready", durationMs: 60_000 }]);
    expect(await service.handle(start)).toMatchObject({ ok: true });
  });

  it("marks a cancelled or empty import as failed", async () => {
    const { store, service } = setup();
    await service.handle(start);
    expect(await service.handle({ type: "import.finish", sessionId: "ses_1", complete: false })).toMatchObject({ ok: true });
    expect((await store.get("ses_1"))?.session.status).toBe("failed");
    await service.handle(start);
    expect(await service.handle({ type: "import.finish", sessionId: "ses_2", complete: true })).toMatchObject({ ok: false, code: "IMPORT_FAILED" });
  });

  it("refuses by code what doesn't belong to the import", async () => {
    const { service } = setup();
    expect(await service.handle({ type: "import.start" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await service.handle({ ...start, profile: "x" })).toMatchObject({ ok: false, code: "SUMMARY_PROFILE_UNKNOWN" });
    expect(await service.chunk(chunk)).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });
    expect(await service.chunk({})).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await service.handle({ type: "import.finish", sessionId: "ses_9", complete: true })).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });
  });
});

describe("serveRecording", () => {
  it("serves a part whole and in ranges, and nothing else", async () => {
    const { recordings } = setup();
    await recordings.write(chunk);
    const file = await readFile(join(root, "ses_1", "mic-001.webm"));
    const get = (url: string, range?: string) => serveRecording(new Request(url, range ? { headers: { range } } : {}), recordings);
    const url = recordingUrl("ses_1", "p1");

    const whole = await get(url);
    expect(whole.status).toBe(200);
    expect(Buffer.from(await whole.arrayBuffer()).equals(file)).toBe(true);
    const some = await get(url, "bytes=100-199");
    expect(some.status).toBe(206);
    expect(some.headers.get("content-range")).toBe(`bytes 100-199/${file.length}`);
    expect(Buffer.from(await some.arrayBuffer()).equals(file.subarray(100, 200))).toBe(true);
    expect(Buffer.from(await (await get(url, "bytes=100-")).arrayBuffer()).equals(file.subarray(100))).toBe(true);
    expect((await get(url, `bytes=${file.length}-`)).status).toBe(416);
    for (const bad of [recordingUrl("ses_1", "p9"), recordingUrl("../ses_1", "p1"), "notetaker-audio://recording/ses_1", "notetaker-audio://recording/%E0%A4%A/p1"]) {
      expect((await get(bad)).status).toBe(404);
    }
  });
});

describe("playback positions", () => {
  const part = (id: string, startedAt: number, durationMs: number, channel: "mic" | "system" = "mic"): RecordingPart => ({ id, channel, file: `${id}.webm`, startedAt, durationMs, status: "ready" });
  const session = { createdAt: 0, startedAt: 1_000 };
  const parts = [part("a", 1_000, 60_000), part("s", 1_000, 200_000, "system"), part("b", 101_000, 60_000)];

  it("finds the part and place of a line, just before it starts", () => {
    expect(positionAt(session, parts, "mic", 30_000)).toMatchObject({ part: { id: "a" }, seconds: 29.5 });
    expect(positionAt(session, parts, "mic", 110_000)).toMatchObject({ part: { id: "b" }, seconds: 9.5 });
    expect(positionAt(session, parts, "system", 110_000)).toMatchObject({ part: { id: "s" } });
    // In the pause: on with the next part.
    expect(positionAt(session, parts, "mic", 80_000)).toMatchObject({ part: { id: "b" }, seconds: 0 });
    expect(positionAt(session, parts, "mic", 500_000)).toBeUndefined();
  });

  it("maps back to session time, the next part, and the line being heard", () => {
    expect(sessionTime(session, { part: parts[2]!, seconds: 2 })).toBe(102_000);
    expect(nextPart(parts, parts[0]!)?.id).toBe("b");
    expect(nextPart(parts, parts[2]!)).toBeUndefined();
    const lines = [{ channel: "mic" as const, startMs: 0 }, { channel: "system" as const, startMs: 500 }, { channel: "mic" as const, startMs: 900 }];
    expect(lineAt(lines, "mic", 800)).toBe(lines[0]);
    expect(lineAt(lines, "mic", 1_000)).toBe(lines[2]);
  });

  it("knows how far the recording reaches, from its parts or else from the session", () => {
    expect(recordedMs(session, parts)).toBe(200_000);
    expect(recordedMs(session, [{ ...parts[0]!, status: "open" }])).toBe(0);
    expect(recordedMs({ ...session, endedAt: 31_000 }, [])).toBe(30_000);
  });

  const turn = (channel: "mic" | "system", startMs: number, endMs: number, speaker: number) => ({ channel, startMs, endMs, speaker });
  const turns = [turn("mic", 0, 10_000, 1), turn("mic", 10_000, 20_000, 1), turn("system", 12_000, 18_000, 3), turn("mic", 50_000, 60_000, 2), turn("mic", 70_000, 70_000, 2), turn("mic", 90_000, 150_000, 1)];

  it("knows who is heard on a channel at a moment", () => {
    expect(speakerAt(turns, "mic", 15_000)).toBe(1);
    expect(speakerAt(turns, "system", 15_000)).toBe(3);
    expect(speakerAt(turns, "mic", 55_000)).toBe(2);
    // Between turns nobody is named; a turn ends before its last millisecond.
    expect(speakerAt(turns, "mic", 30_000)).toBeUndefined();
    expect(speakerAt(turns, "mic", 60_000)).toBeUndefined();
  });

  it("draws one channel's turns as a strip: joined when they touch, cut at the end", () => {
    // 100 s over a strip 1000 wide: 10 per second.
    expect(stripMarks(turns, "mic", 100_000)).toEqual([
      { x: 0, width: 200, speaker: 1 },
      { x: 500, width: 100, speaker: 2 },
      { x: 900, width: 100, speaker: 1 },
    ]);
    expect(stripMarks(turns, "system", 100_000)).toEqual([{ x: 120, width: 60, speaker: 3 }]);
    // A turn too short to see still gets a mark.
    expect(stripMarks([turn("mic", 0, 10, 1)], "mic", 100_000)).toEqual([{ x: 0, width: 1, speaker: 1 }]);
    expect(stripMarks(turns, "mic", 0)).toEqual([]);
  });

  it("steps through the speeds and comes back to normal", () => {
    const seen = [1];
    for (let i = 0; i < 5; i++) seen.push(nextSpeed(seen.at(-1)!));
    expect(seen).toEqual([1, 1.25, 1.5, 2, 0.75, 1]);
    expect(nextSpeed(3)).toBe(1);
    expect(seen.slice(0, 5).map(speedLabel)).toEqual(["1.0x", "1.25x", "1.5x", "2.0x", "0.75x"]);
  });
});
