import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { errorCode } from "@notetaker/core";
import { RecordingManifest, type RecordingChunk } from "@notetaker/protocol";
import { RecordingStore } from "../src/main/recording-store.js";
import { finalizeWebm } from "../src/main/webm.js";
import { liveWebm } from "./webm-fixture.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "recordings-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const live = liveWebm(60_000);
const third = Math.ceil(live.length / 3);
const chunk = (seq: number, over: Partial<RecordingChunk> = {}): RecordingChunk => ({
  sessionId: "ses_1",
  channel: "mic",
  partId: "p1",
  seq,
  startedAt: 5_000,
  data: live.subarray(seq * third, (seq + 1) * third),
  last: seq === 2,
  ...over,
});
const file = (name: string) => join(root, "ses_1", name);
const manifest = async () => RecordingManifest.parse(JSON.parse(await readFile(file("recording.json"), "utf8")));

describe("RecordingStore", () => {
  it("appends chunks and completes the part on the last one", async () => {
    const store = new RecordingStore(root);
    await store.write(chunk(0));
    expect(store.isOpen("p1")).toBe(true);
    expect((await manifest()).parts).toMatchObject([{ status: "open", startedAt: 5_000 }]);
    await store.write(chunk(1));
    await store.write(chunk(1)); // sent twice: stored once
    await store.write(chunk(2));
    expect(store.isOpen("p1")).toBe(false);
    expect(await store.get("ses_1")).toEqual([{ id: "p1", channel: "mic", file: "mic-001.webm", startedAt: 5_000, status: "ready", durationMs: 60_000 }]);
    expect((await readFile(file("mic-001.webm"))).equals(finalizeWebm(live)!.bytes)).toBe(true);
    expect(await readdir(join(root, "ses_1"))).toEqual(["mic-001.webm", "recording.json"]);
  });

  it("completes what a crash left open in every sessions folder", async () => {
    const other = await mkdtemp(join(tmpdir(), "nt-rec-other-"));
    try {
      const crashed = new RecordingStore(other);
      await crashed.write(chunk(0));
      const roots = [root, other];
      const store = new RecordingStore({ roots: () => roots, dir: (id) => join(id === "ses_1" ? other : root, id) });
      await store.recover();
      expect((await store.get("ses_1"))?.[0]).toMatchObject({ status: "ready" });
      await crashed.close();
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("has every acknowledged chunk on disk, and completes it after a crash", async () => {
    const crashed = new RecordingStore(root);
    await crashed.write(chunk(0));
    await crashed.write(chunk(1));
    expect((await stat(file("mic-001.webm"))).size).toBe(2 * third);
    // The app is gone; a new one starts on the same folder.
    const store = new RecordingStore(root);
    await store.recover();
    const [part] = (await store.get("ses_1"))!;
    expect(part).toMatchObject({ status: "ready" });
    expect(part!.durationMs).toBeGreaterThan(39_000);
    await crashed.close();
  });

  it("starts a new file for each part and channel", async () => {
    const store = new RecordingStore(root);
    await store.write(chunk(0, { data: live, last: true }));
    await store.write(chunk(0, { partId: "p2", data: live, last: true }));
    await store.write(chunk(0, { partId: "p3", channel: "system", data: live, last: true }));
    expect((await store.get("ses_1"))!.map((p) => p.file)).toEqual(["mic-001.webm", "mic-002.webm", "system-003.webm"]);
  });

  it("never overwrites audio, even when the manifest was lost", async () => {
    const store = new RecordingStore(root);
    await store.write(chunk(0, { data: live, last: true }));
    await writeFile(file("recording.json"), "garbage");
    await store.write(chunk(0, { partId: "p2", data: live, last: true }));
    expect((await store.get("ses_1"))!.map((p) => p.file)).toEqual(["mic-002.webm"]);
    expect((await stat(file("mic-001.webm"))).size).toBeGreaterThan(0);
  });

  it("refuses a gap and chunks after the end, by code", async () => {
    const store = new RecordingStore(root);
    await store.write(chunk(0));
    expect(errorCode(await store.write(chunk(2)).catch((e: unknown) => e))).toBe("RECORDING_WRITE_FAILED");
    await store.write(chunk(1));
    await store.write(chunk(2));
    expect(errorCode(await store.write(chunk(0)).catch((e: unknown) => e))).toBe("RECORDING_WRITE_FAILED");
    expect(errorCode(await store.write(chunk(0, { sessionId: "../x" })).catch((e: unknown) => e))).toBe("RECORDING_WRITE_FAILED");
  });

  it("keeps an unreadable part as it is and says so", async () => {
    const warnings: string[] = [];
    const store = new RecordingStore(root, (m) => warnings.push(m));
    await store.write(chunk(0, { data: Buffer.from("noise"), last: true }));
    expect(await store.get("ses_1")).toMatchObject([{ status: "damaged" }]);
    expect(await readFile(file("mic-001.webm"), "utf8")).toBe("noise");
    expect(warnings).toHaveLength(1);
  });

  it("ignores a part that never recorded anything", async () => {
    const store = new RecordingStore(root);
    await store.write(chunk(0, { data: new Uint8Array(), last: true }));
    expect(await store.get("ses_1")).toBeUndefined();
    expect(await store.get("../x")).toBeUndefined();
  });

  it("waits for the last chunk when quitting, but not for ever", async () => {
    const store = new RecordingStore(root);
    await store.whenDrained(10_000); // nothing open: returns at once
    await store.write(chunk(0));
    await store.whenDrained(1);
    expect(store.isOpen("p1")).toBe(true);
    const drained = store.whenDrained(10_000);
    await store.write(chunk(1));
    await store.write(chunk(2));
    await drained;
    expect(store.isOpen("p1")).toBe(false);
    await store.write(chunk(0, { partId: "p2" }));
    await store.close();
    expect((await store.get("ses_1"))![1]).toMatchObject({ status: "ready" });
  });

  it("takes a new part after a crash and forgets the cut, as the recording got longer", async () => {
    const crashed = new RecordingStore(root);
    await crashed.write(chunk(0));
    const store = new RecordingStore(root);
    await store.recover();
    await store.setTrimOptions("ses_1", [{ trim: { startMs: 0, endMs: 10_000 }, audioMs: 10_000, recommended: true }, { trim: null, audioMs: 20_000, recommended: false }]);
    expect(await store.trim("ses_1")).toEqual({ startMs: 0, endMs: 10_000 });

    await store.clearTrim("ses_1");
    await store.clearTrim("ses_none"); // no recording: nothing to forget
    expect(await store.trim("ses_1")).toBeUndefined();
    expect(await store.trimOptions("ses_1")).toBeUndefined();

    for (const seq of [0, 1, 2]) await store.write(chunk(seq, { partId: "p2", startedAt: 90_000 }));
    expect(await store.get("ses_1")).toMatchObject([
      { id: "p1", file: "mic-001.webm", startedAt: 5_000, status: "ready" },
      { id: "p2", file: "mic-002.webm", startedAt: 90_000, status: "ready", durationMs: 60_000 },
    ]);
    await crashed.close();
  });
});
