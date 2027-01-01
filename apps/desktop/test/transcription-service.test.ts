import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeJobTranscriber, NotetakerError, type BatchClip, type BatchTranscriber } from "@notetaker/core";
import { TranscriptionStatus, type Session, type TranscriptionSpeedFile } from "@notetaker/protocol";
import { FileSessionStore } from "../src/main/file-session-store.js";
import { RecordingStore } from "../src/main/recording-store.js";
import { TranscriptionService, type TranscriptionServiceDeps } from "../src/main/transcription-service.js";
import { liveWebm } from "./webm-fixture.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "transcription-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const session: Session = { id: "ses_1", title: "Game", profile: "ttrpg-session", status: "done", channels: ["mic"], sttEngine: "none", languages: [], createdAt: 1_000, startedAt: 1_000, endedAt: 200_000 };

class Scripted implements BatchTranscriber {
  readonly id = "fake";
  calls = 0;
  readonly heard: BatchClip[] = [];
  /** Runs before the nth clip is answered. */
  constructor(private readonly on: (n: number) => void | Promise<void> = () => undefined) {}
  async transcribe(clip: BatchClip) {
    this.heard.push(clip);
    await this.on(++this.calls);
    return [{ text: `Line ${this.calls}`, startMs: 0, endMs: 1_000, language: "mk" }];
  }
}

async function setup(transcriber: BatchTranscriber, over: Partial<TranscriptionServiceDeps> = {}) {
  const store = new FileSessionStore(root);
  const recordings = new RecordingStore(root);
  if (!(await store.get("ses_1"))) {
    await store.putSession(session);
    const chunk = { sessionId: "ses_1", channel: "mic" as const, seq: 0, last: true };
    await recordings.write({ ...chunk, partId: "p1", startedAt: 1_000, data: liveWebm(60_000) });
    await recordings.write({ ...chunk, partId: "p2", startedAt: 101_000, data: liveWebm(30_000) });
  }
  const published: TranscriptionStatus[] = [];
  let open = 0;
  let time = 0;
  let glossary: string[] = [];
  let preferred: string | undefined;
  const service = new TranscriptionService({
    root,
    recordings,
    store,
    activeSessionId: () => undefined,
    isBusy: () => false,
    decideTrim: async () => null,
    glossary: { load: async () => glossary, save: async (terms) => void (glossary = terms) },
    clock: { now: () => (time += 10_000) },
    // One block of the fixture is 60 ms; loud, so no clip counts as silent.
    decode: async (webm) => new Int16Array(countBlocks(webm) * 960).fill(5_000),
    engines: [
      { id: "local", title: "On this laptop", cloud: false, made: (id) => id !== "cloud-fake" },
      { id: "cloud", title: "Cloud", cloud: true, made: (id) => id === "cloud-fake" },
    ],
    preferred: { load: async () => preferred, save: async (id) => void (preferred = id) },
    locate: (languages, engine) => ({ model: engine === "cloud" ? "cloud-1" : "large", languages }),
    open: async () => {
      open++;
      return { transcriber, close: async () => void open-- };
    },
    delay: async () => undefined,
    publish: (s) => published.push(TranscriptionStatus.parse(s)),
    warn: () => undefined,
    ...over,
  });
  return { service, store, published, openEngines: () => open };
}
function countBlocks(webm: Buffer): number {
  let n = 0;
  for (let at = webm.indexOf(Buffer.from("a31000000781", "hex")); at >= 0; at = webm.indexOf(Buffer.from("a31000000781", "hex"), at + 1)) n++;
  return n;
}
const start = { type: "transcription.start", sessionId: "ses_1", languages: ["mk"] };
const status = { type: "transcription.status", sessionId: "ses_1" };

describe("TranscriptionService", () => {
  it("turns a recording with a pause into a transcript on the session's timeline", async () => {
    const { service, store, published, openEngines } = await setup(new Scripted());
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "ready", languages: ["mk"], model: "large" } });
    expect(await service.handle(start)).toMatchObject({ ok: true, status: { state: "running" } });
    await service.idle();
    const record = (await store.get("ses_1"))!;
    expect(record.session).toMatchObject({ status: "done", endedAt: 200_000, sttEngine: "fake", sttModel: "large" });
    expect(record.segments.map((s) => s.seq)).toEqual(record.segments.map((_, i) => i));
    expect(record.segments[0]).toMatchObject({ text: "Line 1", startMs: 0, language: "mk" });
    // The second part was recorded 100 s into the session.
    expect(record.segments.some((s) => s.startMs === 100_000)).toBe(true);
    expect(published.at(-1)).toMatchObject({ state: "done" });
    expect(openEngines()).toBe(0);
    expect(await service.handle(start)).toMatchObject({ ok: false, code: "TRANSCRIPTION_EXISTS" });
  });

  it("transcribes only the stretch that was found, and says how long it will take", async () => {
    const { service, store, published } = await setup(new Scripted(), { decideTrim: async () => ({ startMs: 0, endMs: 60_000 }) });
    await service.handle(start);
    await service.idle();
    const record = (await store.get("ses_1"))!;
    expect(record.segments.every((s) => s.startMs < 60_000)).toBe(true);
    expect(record.session.endedAt).toBe(61_000);
    expect(published.map((s) => s.phase)).toEqual(expect.arrayContaining(["trim", "prepare", "transcribe"]));
    expect(published.findLast((s) => s.state === "running")).toMatchObject({ remainingMs: 0, doneMs: 60_000, totalMs: 60_000 });
  });

  it("goes on after the app was killed, also with a torn last line", async () => {
    // Never answers the third clip: the app dies while it waits.
    const first = await setup(new Scripted((n) => (n === 3 ? new Promise<void>(() => undefined) : undefined)));
    await first.service.handle(start);
    const log = join(root, "ses_1", "transcription.jsonl");
    await expect.poll(async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).length).toBe(3);
    await appendFile(log, '\n{"partId":"p1","sta');

    const transcriber = new Scripted();
    const second = await setup(transcriber);
    expect(await second.service.handle(status)).toMatchObject({ ok: true, status: { state: "partial" } });
    await second.service.handle(start);
    await second.service.idle();
    const { segments } = (await second.store.get("ses_1"))!;
    expect(segments).toHaveLength(transcriber.calls + 2);
    expect(new Set(segments.map((s) => s.startMs)).size).toBe(segments.length);
  });

  it("keeps the finished work when only the end is changed", async () => {
    let trim = { startMs: 0, endMs: 80_000 };
    const over = { decideTrim: async () => trim };
    const first = await setup(new Scripted((n) => { if (n > 2) throw new Error("down"); }), over);
    await first.service.handle(start);
    await first.service.idle();
    trim = { startMs: 0, endMs: 200_000 };
    const again = new Scripted();
    const second = await setup(again, over);
    await second.service.handle(start);
    await second.service.idle();
    const { segments } = (await second.store.get("ses_1"))!;
    expect(segments.length).toBe(again.calls + 2);
    expect(segments.some((s) => s.startMs === 100_000)).toBe(true);
    // The bar never goes back to 0 for work that is saved.
    const shown = second.published.filter((s) => s.state === "running").map((s) => s.progress);
    expect(shown[0]).toBeGreaterThan(0.2);
    expect([...shown].sort((a, b) => a - b)).toEqual(shown);
  });

  it("uses and remembers a new glossary without redoing finished clips", async () => {
    let saved = ["Ана"];
    const over = { glossary: { load: async () => saved, save: async (terms: string[]) => void (saved = terms) } };
    const old = new Scripted((n) => { if (n > 2) throw new Error("down"); });
    const first = await setup(old, over);
    await first.service.handle(start);
    await first.service.idle();
    expect(old.heard[0]).toMatchObject({ glossary: ["Ана"] });
    const again = new Scripted();
    const second = await setup(again, over);
    await second.service.handle({ ...start, glossary: ["Black Mire"] });
    await second.service.idle();
    expect(again.heard.every((c) => c.glossary?.[0] === "Black Mire")).toBe(true);
    expect((await second.store.get("ses_1"))!.segments).toHaveLength(again.calls + 2);
    expect(await second.service.handle(status)).toMatchObject({ status: { glossary: ["Black Mire"] } });
    expect(await second.service.handle({ ...start, glossary: Array(30).fill("a long name") })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
  });

  it("transcribes again: the old transcript stays whole until the new one is complete, and on disk after", async () => {
    const first = await setup(new Scripted());
    await first.service.handle(start);
    await first.service.idle();
    const { store } = first;
    const old = (await store.get("ses_1"))!;
    await store.putSummary({ sessionId: "ses_1", overview: "Old", sections: [], createdAt: 1 });
    await store.putSpeakers({ sessionId: "ses_1", turns: [{ channel: "mic", startMs: 0, endMs: 900, speaker: 1 }], renames: [{ speaker: 1, name: "Ана", at: 0 }], createdAt: 1 });
    const again = { ...start, again: true };

    // Fails halfway: nothing changed, and it can continue.
    const failing = await setup(new Scripted((n) => { if (n > 2) throw new Error("down"); }));
    expect(await failing.service.handle(again)).toMatchObject({ ok: true, status: { state: "running", again: true } });
    expect(failing.service.isRunningFor("ses_1")).toBe(true);
    await failing.service.idle();
    expect(failing.published.at(-1)).toMatchObject({ state: "partial", again: true, lastError: "TRANSCRIPTION_FAILED" });
    expect(await store.get("ses_1")).toMatchObject({ segments: old.segments, summary: { overview: "Old" } });

    const transcriber = new Scripted();
    const second = await setup(transcriber);
    expect(await second.service.handle(start)).toMatchObject({ ok: false, code: "TRANSCRIPTION_EXISTS" });
    await second.service.handle(again);
    await second.service.idle();
    expect(second.published.at(-1)).toMatchObject({ state: "done" });
    const now = (await store.get("ses_1"))!;
    expect(now).toMatchObject({ revision: 2, session: { status: "done", endedAt: old.session.endedAt }, speakers: { renames: [{ name: "Ана" }] } });
    expect(now.summary).toBeUndefined();
    expect(now.segments).toHaveLength(transcriber.calls + 2);
    const ids = new Set(old.segments.map((s) => s.id));
    expect(now.segments.some((s) => ids.has(s.id))).toBe(false);
    expect((await readFile(join(root, "ses_1", "segments.jsonl"), "utf8")).split("\n").filter(Boolean)).toHaveLength(old.segments.length);
    expect(await readFile(join(root, "ses_1", "session-1.json"), "utf8")).toContain("Old");

    // A third one is really made, not read from a finished log.
    const third = new Scripted();
    const last = await setup(third);
    await last.service.handle(again);
    await last.service.idle();
    expect(third.calls).toBe(old.segments.length);
    expect((await store.get("ses_1"))!.revision).toBe(3);
  });

  it("doesn't call a new transcript ready when it stopped before its first clip", async () => {
    const first = await setup(new Scripted());
    await first.service.handle(start);
    await first.service.idle();
    const { service, published } = await setup(new Scripted(), { open: () => Promise.reject(new Error("no engine")) });
    await service.handle({ ...start, again: true });
    await service.idle();
    expect(published.at(-1)).toMatchObject({ state: "partial", again: true, progress: 0, lastError: "STT_OPEN_FAILED" });
    expect(await service.handle(status)).toMatchObject({ status: { state: "done", lastError: "STT_OPEN_FAILED" } });
  });

  it("starts over when the language changes", async () => {
    const first = await setup(new Scripted((n) => { if (n > 1) throw new Error("down"); }));
    await first.service.handle(start);
    await first.service.idle();
    expect(await first.service.handle(status)).toMatchObject({ ok: true, status: { state: "partial", lastError: "TRANSCRIPTION_FAILED" } });
    const again = new Scripted();
    const second = await setup(again);
    await second.service.handle({ ...start, languages: ["en"] });
    await second.service.idle();
    expect((await second.store.get("ses_1"))!.segments).toHaveLength(again.calls);
  });

  it("stops on request, keeps the work, and frees the engine", async () => {
    let reached!: () => void;
    const second = new Promise<void>((r) => (reached = r));
    let fail!: (e: Error) => void;
    const { service, openEngines } = await setup(
      new Scripted((n) => {
        if (n !== 2) return n > 2 ? Promise.reject(new Error("engine is gone")) : undefined;
        reached();
        return new Promise<void>((_, reject) => (fail = reject));
      }),
    );
    await service.handle(start);
    await second;
    const stop = service.handle({ type: "transcription.stop", sessionId: "ses_1" });
    fail(new Error("engine was closed"));
    const stopped = await stop;
    expect(stopped).toMatchObject({ ok: true, status: { state: "partial" } });
    expect(stopped.ok && stopped.status.lastError).toBeUndefined();
    expect(openEngines()).toBeLessThanOrEqual(0);
  });

  it("waits while another session is recorded", async () => {
    let recording: string | undefined = "ses_2";
    let waits = 0;
    const { service, store } = await setup(new Scripted(), {
      activeSessionId: () => recording,
      delay: async () => {
        if (++waits === 3) recording = undefined;
      },
    });
    await service.handle(start);
    await service.idle();
    expect(waits).toBe(3);
    expect((await store.get("ses_1"))!.segments.length).toBeGreaterThan(0);
  });

  it("refuses by code what it can't do", async () => {
    const live = await setup(new Scripted(), { activeSessionId: () => "ses_1" });
    expect(await live.service.handle(start)).toMatchObject({ ok: false, code: "RECORDING_NOT_FOUND" });
    expect(await live.service.handle(status)).toMatchObject({ ok: true, status: { state: "none" } });
    const { service } = await setup(new Scripted());
    expect(await service.handle({ type: "transcription.start" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await service.handle({ ...start, sessionId: "ses_x" })).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });
    const [one, two] = await Promise.all([service.handle(start), service.handle(start)]);
    expect(one).toMatchObject({ ok: true });
    expect(two).toMatchObject({ ok: false, code: "TRANSCRIPTION_BUSY" });
    await service.idle();
    const bare = await setup(new Scripted(), { locate: () => undefined });
    expect(await bare.service.handle({ ...start, again: true })).toMatchObject({ ok: false, code: "STT_ENGINE_MISSING" });
  });

  it("offers the ways to transcribe, uses the chosen one and remembers it", async () => {
    const opened: string[] = [];
    const cloud = new Scripted();
    Object.assign(cloud, { id: "cloud-fake" });
    const { service, store } = await setup(cloud, {
      locate: (languages, engine) => (engine === "cloud" ? { model: "cloud-1", languages } : undefined),
      open: async (_languages, engine) => (opened.push(engine), { transcriber: cloud, close: async () => undefined }),
    });
    expect(await service.handle(status)).toMatchObject({
      ok: true,
      status: {
        state: "ready",
        engine: "local",
        model: null,
        engines: [
          { id: "local", title: "On this laptop", cloud: false, model: null },
          { id: "cloud", title: "Cloud", cloud: true, model: "cloud-1" },
        ],
      },
    });
    expect(await service.handle(start)).toMatchObject({ ok: false, code: "STT_ENGINE_MISSING" });
    expect(await service.handle({ ...start, engine: "nowhere" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await service.handle({ ...start, engine: "cloud" })).toMatchObject({ ok: true, status: { state: "running", engine: "cloud" } });
    await service.idle();
    expect(opened).toEqual(["cloud"]);
    expect((await store.get("ses_1"))!.session).toMatchObject({ sttEngine: "cloud-fake", sttModel: "cloud-1" });
    // The next time nothing is named, the remembered one is offered and used.
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { engine: "cloud", model: "cloud-1" } });
    await service.handle({ ...start, again: true });
    await service.idle();
    expect(opened).toEqual(["cloud", "cloud"]);
  });

  it("goes on with the way a started transcript was made, and says when a cloud one has no key", async () => {
    let fail = true;
    const cloud = new Scripted((n) => {
      if (fail && n === 2) throw new NotetakerError("STT_NO_CREDIT");
    });
    Object.assign(cloud, { id: "cloud-fake" });
    const opened: string[] = [];
    let key = true;
    const { service } = await setup(cloud, {
      locate: (languages, engine) => (engine === "cloud" && !key ? undefined : { model: engine === "cloud" ? "cloud-1" : "large", languages }),
      open: async (_languages, engine) => (opened.push(engine), { transcriber: cloud, close: async () => undefined }),
      preferred: { load: async () => "local", save: async () => undefined },
    });
    await service.handle({ ...start, engine: "cloud" });
    await service.idle();
    // The service's own word for it, not "couldn't be transcribed".
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "partial", lastError: "STT_NO_CREDIT", engine: "cloud" } });
    expect(cloud.calls).toBe(2);
    key = false;
    expect(await service.handle(start)).toMatchObject({ ok: false, code: "STT_KEY_MISSING" });
    key = true;
    fail = false;
    await service.handle(start);
    await service.idle();
    expect(opened).toEqual(["cloud", "cloud"]);
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "done" } });
  });
});

describe("TranscriptionService with a service that takes the whole recording", () => {
  const cloudStart = { ...start, engine: "cloud" };
  const talk = (n: number) => [
    { text: `A${n}`, startMs: 1_000, endMs: 2_000, speaker: "1" },
    { text: `B${n}`, startMs: 3_000, endMs: 4_000, speaker: "2" },
  ];
  async function whole(jobs: FakeJobTranscriber, over: Partial<TranscriptionServiceDeps> = {}) {
    const pieces = new Scripted();
    Object.assign(pieces, { id: "cloud-fake" });
    const uploaded: string[] = [];
    let stopAtWait: number | undefined;
    let waits = 0;
    const made = await setup(pieces, {
      engines: [
        { id: "local", title: "On this laptop", cloud: false, made: (id) => id === "fake" },
        { id: "cloud", title: "Cloud", cloud: true, made: (id) => id === "cloud-fake" || id === "fake-jobs" },
      ],
      openJobs: async (engine) => (engine === "cloud" ? { transcriber: jobs, close: async () => undefined } : undefined),
      upload: async (path) => (uploaded.push(path.split("/").pop()!), new Blob(["x"])),
      delay: async () => {
        if (++waits === stopAtWait) void made.service.handle({ type: "transcription.stop", sessionId: "ses_1" });
      },
      ...over,
    });
    return { ...made, pieces, uploaded, stopAt: (n: number) => void ((stopAtWait = n), (waits = 0)) };
  }

  it("sends each recording file as one job and stores the service's speakers", async () => {
    const jobs = new FakeJobTranscriber(talk);
    const { service, store, published, pieces, uploaded } = await whole(jobs);
    await service.handle(cloudStart);
    await service.idle();
    expect(uploaded).toHaveLength(2);
    expect(pieces.calls).toBe(0);
    const record = (await store.get("ses_1"))!;
    expect(record.session).toMatchObject({ status: "done", sttEngine: "fake-jobs", sttModel: "cloud-1" });
    expect(record.segments.map((x) => [x.text, x.startMs])).toEqual([["A1", 1_000], ["B1", 3_000], ["A2", 101_000], ["B2", 103_000]]);
    expect(record.segments[0]).not.toHaveProperty("speaker");
    expect(record.speakers).toMatchObject({ sessionId: "ses_1", renames: [], turns: [{ speaker: 1, startMs: 1_000 }, { speaker: 2 }, { speaker: 3, startMs: 101_000 }, { speaker: 4 }] });
    expect(published.map((x) => x.phase).filter((x, i, all) => x !== all[i - 1])).toEqual(["trim", "prepare", "upload", "wait", "upload", "wait", undefined]);
    expect(published.at(-1)).toMatchObject({ state: "done" });
    expect(jobs.discarded).toEqual(["job-1", "job-2"]);
  });

  it("continues with the same job after a stop: nothing is uploaded twice", async () => {
    const jobs = new FakeJobTranscriber(talk);
    jobs.looksNeeded = 3;
    const saved: unknown[] = [];
    const { service, store, uploaded, stopAt } = await whole(jobs, { speeds: { load: async () => undefined, save: async (f) => void saved.push(f) } });
    stopAt(2);
    await service.handle(cloudStart);
    await service.idle();
    expect(uploaded).toHaveLength(1);
    expect(jobs.discarded).toEqual([]);
    expect((await store.get("ses_1"))!.session.sttEngine).toBe("none");
    // Work to continue, the way it was started.
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "partial", engine: "cloud" } });

    await service.handle(start);
    await service.idle();
    expect(uploaded).toHaveLength(2);
    expect(jobs.submitted).toHaveLength(2);
    expect((await store.get("ses_1"))!.segments).toHaveLength(4);
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "done" } });
    // A job picked up again was under way for an unknown time: not timed.
    expect(saved).toEqual([]);
  });

  it("goes on in pieces when the service gave up on the recording twice, and says so", async () => {
    const jobs = new FakeJobTranscriber(talk);
    jobs.failing = new Set([1, 2]);
    const { service, store, published, pieces, uploaded } = await whole(jobs);
    await service.handle(cloudStart);
    await service.idle();
    expect(uploaded).toHaveLength(2);
    expect(jobs.discarded).toEqual(["job-1", "job-2"]);
    expect(pieces.calls).toBeGreaterThan(0);
    expect(published.some((x) => x.inPieces === true && x.phase === "transcribe")).toBe(true);
    const record = (await store.get("ses_1"))!;
    expect(record.session.sttEngine).toBe("cloud-fake");
    expect(record.speakers).toBeUndefined();
    // Continuing a transcript started in pieces doesn't try the whole again.
    expect(jobs.submitted).toHaveLength(2);
  });

  it("uses pieces for a file longer than one job takes, and the chosen stretch only", async () => {
    const long = new FakeJobTranscriber(talk);
    long.maxJobMs = 50_000;
    const a = await whole(long);
    await a.service.handle(cloudStart);
    await a.service.idle();
    expect(long.submitted).toHaveLength(0);
    expect(a.pieces.calls).toBeGreaterThan(0);
  });

  it("keeps only the lines of the chosen stretch", async () => {
    const jobs = new FakeJobTranscriber(talk);
    const { service, store } = await whole(jobs, { decideTrim: async () => ({ startMs: 2_500, endMs: 102_000 }) });
    await service.handle(cloudStart);
    await service.idle();
    const record = (await store.get("ses_1"))!;
    expect(record.segments.map((x) => x.text)).toEqual(["B1", "A2"]);
    expect(record.speakers!.turns.map((t) => t.speaker)).toEqual([1, 2]);
  });

  it("reports a refusal by its code and keeps the job for later", async () => {
    const jobs = new FakeJobTranscriber(talk);
    jobs.onLook = () => {
      throw new NotetakerError("STT_NO_CREDIT");
    };
    const { service, pieces } = await whole(jobs);
    await service.handle(cloudStart);
    await service.idle();
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "partial", lastError: "STT_NO_CREDIT" } });
    expect(pieces.calls).toBe(0);
    jobs.onLook = () => undefined;
    await service.handle(start);
    await service.idle();
    expect(jobs.submitted).toHaveLength(2);
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "done" } });
  });
});

describe("TranscriptionService, how long it will take", () => {
  function speedBook() {
    let file: TranscriptionSpeedFile | undefined;
    return { speeds: { load: async () => file, save: async (f: TranscriptionSpeedFile) => void (file = f) }, file: () => file };
  }
  const engines = [
    { id: "local", title: "On this laptop", cloud: false, made: (id: string) => id !== "cloud-fake" && id !== "fake-jobs" },
    { id: "cloud", title: "Cloud", cloud: true, made: (id: string) => id === "cloud-fake" || id === "fake-jobs", usdPerHour: async () => 0.1 },
  ];

  it("has no speed before anything was transcribed here, and says what there is to transcribe", async () => {
    const book = speedBook();
    const { service } = await setup(new Scripted(), { ...book, engines });
    const r = await service.handle(status);
    expect(r).toMatchObject({ ok: true, status: { state: "ready", audioMs: 90_000, recordingMs: 90_000 } });
    expect(r.ok && r.status.engines).toEqual([
      { id: "local", title: "On this laptop", cloud: false, model: "large", speed: null },
      { id: "cloud", title: "Cloud", cloud: true, model: "cloud-1", speed: null, usdPerHour: 0.1 },
    ]);
  });

  it("gives no speed and no price where nothing measures or charges", async () => {
    const { service } = await setup(new Scripted());
    const r = await service.handle(status);
    expect(r.ok && r.status.engines).toEqual([
      { id: "local", title: "On this laptop", cloud: false, model: "large" },
      { id: "cloud", title: "Cloud", cloud: true, model: "cloud-1" },
    ]);
  });

  it("says a price was not given, and counts only the chosen stretch as audio to transcribe", async () => {
    const { service, store } = await setup(new Scripted(), { engines: [engines[0]!, { ...engines[1]!, usdPerHour: async () => undefined }] });
    const recordings = new RecordingStore(root);
    expect(await store.get("ses_1")).toBeDefined();
    await recordings.setTrim("ses_1", { startMs: 0, endMs: 30_000 });
    const r = await service.handle(status);
    expect(r).toMatchObject({ ok: true, status: { audioMs: 30_000, recordingMs: 90_000 } });
    expect(r.ok && r.status.engines?.[1]).toMatchObject({ usdPerHour: null });
  });

  it("remembers how fast its own clips went, for the way and the model, and says it the next time", async () => {
    const book = speedBook();
    const scripted = new Scripted();
    const { service } = await setup(scripted, { ...book, engines });
    await service.handle(start);
    await service.idle();
    // The test clock moves 10 s each time it is read: once before and once after a clip.
    expect(book.file()).toMatchObject({ schemaVersion: 1, speeds: [{ engine: "local", model: "large", audioMs: 90_000, workMs: scripted.calls * 10_000 }] });
    const r = await service.handle(status);
    expect(r.ok && r.status.engines?.map((e) => e.speed)).toEqual([(scripted.calls * 10_000) / 90_000, null]);
  });

  it("does not count clips it only read back, nor a run too short to tell", async () => {
    const book = speedBook();
    let stop: (() => void) | undefined;
    const scripted = new Scripted((n) => {
      if (n === 1) stop?.();
    });
    const first = await setup(scripted, { ...book, engines });
    stop = () => void first.service.handle({ type: "transcription.stop", sessionId: "ses_1" });
    await first.service.handle(start);
    await first.service.idle();
    const before = scripted.calls;
    const kept = book.file();
    // What was heard before the stop is under a minute of audio: nothing is kept.
    expect(kept?.speeds ?? []).toEqual([]);

    stop = undefined;
    const second = await setup(scripted, { ...book, engines });
    await second.service.handle(start);
    await second.service.idle();
    const entry = book.file()?.speeds[0];
    expect(entry).toMatchObject({ engine: "local", workMs: (scripted.calls - before) * 10_000 });
    expect(entry!.audioMs).toBeLessThan(90_000);
  });

  it("goes on when the speed can't be saved", async () => {
    const warned: string[] = [];
    const { service, store } = await setup(new Scripted(), {
      engines,
      speeds: { load: async () => undefined, save: async () => Promise.reject(new Error("disk full")) },
      warn: (m) => warned.push(m),
    });
    await service.handle(start);
    await service.idle();
    expect((await store.get("ses_1"))!.session.status).toBe("done");
    expect(warned.some((m) => m.includes("speed"))).toBe(true);
  });

  it("times a service that takes the recording whole, by the whole recording", async () => {
    const talk = () => [{ text: "A", startMs: 1_000, endMs: 2_000, speaker: "1" }];
    const jobsOf = (jobs: FakeJobTranscriber, book: ReturnType<typeof speedBook>, delay: () => Promise<void> = async () => undefined) =>
      setup(Object.assign(new Scripted(), { id: "cloud-fake" }), { ...book, engines, openJobs: async (engine) => (engine === "cloud" ? { transcriber: jobs, close: async () => undefined } : undefined), upload: async () => new Blob(["x"]), delay });

    const fresh = speedBook();
    const one = await jobsOf(new FakeJobTranscriber(talk), fresh);
    await one.service.handle({ ...start, engine: "cloud" });
    await one.service.idle();
    expect(fresh.file()?.speeds).toMatchObject([{ engine: "cloud", model: "cloud-1", audioMs: 90_000 }]);
    expect(fresh.file()!.speeds[0]!.workMs).toBeGreaterThan(0);
  });
});
