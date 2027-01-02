import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { errorCode, ManualClock, SequentialIds, type VoiceAnalyzer } from "@notetaker/core";
import { SpeakersStatus, type Session, type VoiceBookFile } from "@notetaker/protocol";
import { FileSessionStore } from "../src/main/file-session-store.js";
import { RecordingStore } from "../src/main/recording-store.js";
import { provisionSpeakerModels } from "../src/main/speaker-models.js";
import { SpeakerService, type SpeakerServiceDeps } from "../src/main/speaker-service.js";
import { VoiceBook } from "../src/main/voice-book.js";
import { liveWebm } from "./webm-fixture.js";

let root: string;
let book: VoiceBookFile | undefined;
beforeEach(async () => {
  book = undefined;
  root = await mkdtemp(join(tmpdir(), "speakers-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const session: Session = { id: "ses_1", title: "Game", profile: "ttrpg-session", status: "done", channels: ["mic"], sttEngine: "whisper-local", languages: [], createdAt: 0, startedAt: 0, endedAt: 90_000 };

/** Two people in every block, in a different order each time. */
class TwoPeople implements VoiceAnalyzer {
  readonly id = "fake";
  calls = 0;
  constructor(private readonly on: (n: number) => void | Promise<void> = () => undefined) {}
  async analyze() {
    await this.on(++this.calls);
    const flip = this.calls % 2 === 0;
    return {
      voices: [flip ? [0, 1] : [1, 0], flip ? [1, 0] : [0, 1]].map((embedding) => ({ embedding, speechMs: 9_000 })),
      turns: [{ startMs: 0, endMs: 9_000, voice: 0 }, { startMs: 10_000, endMs: 19_000, voice: 1 }],
    };
  }
}

async function setup(analyzer: VoiceAnalyzer, over: Partial<SpeakerServiceDeps> = {}, transcript = true) {
  const store = new FileSessionStore(root);
  const recordings = new RecordingStore(root);
  if (!(await store.get("ses_1"))) {
    await store.putSession(session);
    if (transcript) await store.appendSegment({ id: "s0", sessionId: "ses_1", seq: 0, channel: "mic", text: "Hi", startMs: 0, endMs: 900 });
    const chunk = { sessionId: "ses_1", channel: "mic" as const, seq: 0, last: true };
    await recordings.write({ ...chunk, partId: "p1", startedAt: 0, data: liveWebm(30_000) });
    await recordings.write({ ...chunk, partId: "p2", startedAt: 60_000, data: liveWebm(30_000) });
  }
  const published: SpeakersStatus[] = [];
  const service = new SpeakerService({
    root, recordings, store,
    clock: new ManualClock(5),
    activeSessionId: () => undefined,
    isBusy: () => false,
    decode: async () => new Int16Array(16 * 30_000).fill(5),
    prepare: async (onProgress) => onProgress(1),
    open: async () => ({ analyzer, close: () => undefined }),
    makeNamer: async () => undefined,
    voiceBook: new VoiceBook({ file: { load: async () => book, save: async (f) => void (book = f) }, clock: new ManualClock(5), ids: new SequentialIds() }),
    delay: async () => undefined,
    publish: (s) => published.push(SpeakersStatus.parse(s)),
    warn: () => undefined,
    ...over,
  });
  return { service, store, published };
}
const start = { type: "speakers.start", sessionId: "ses_1", expected: 2 };
const status = { type: "speakers.status", sessionId: "ses_1" };

describe("SpeakerService", () => {
  it("finds the same people in every part, then regroups without listening again", async () => {
    const analyzer = new TwoPeople();
    const { service, store, published } = await setup(analyzer);
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "ready" } });
    await service.handle(start);
    await service.idle();
    expect(published.map((s) => s.phase)).toContain("download");
    expect(published.at(-1)).toMatchObject({ state: "done" });
    const { speakers } = (await store.get("ses_1"))!;
    expect(speakers).toMatchObject({ expected: 2, createdAt: 5 });
    expect(speakers!.turns.map((t) => [t.startMs, t.speaker])).toEqual([[0, 1], [10_000, 2], [60_000, 2], [70_000, 1]]);

    await service.handle({ ...start, expected: 1 });
    await service.idle();
    expect(analyzer.calls).toBe(2);
    expect(new Set((await store.get("ses_1"))!.speakers!.turns.map((t) => t.speaker))).toEqual(new Set([1]));
  });

  it("names speakers, keeps names when regrouping, and only suggests", async () => {
    let asked: unknown;
    const namer = {
      suggest: async (r: { lines: readonly { who: string }[]; speakers: readonly number[]; expectedNames: readonly string[] }) => {
        asked = { who: r.lines.map((l) => l.who), speakers: r.speakers, expectedNames: r.expectedNames };
        return [{ speaker: 2, name: "Boro", confident: true, segmentId: "s0" }, { speaker: 1, name: "X", confident: true, segmentId: "gone" }];
      },
    };
    const { service, store } = await setup(new TwoPeople(), { makeNamer: async () => namer });
    const rename = { type: "speakers.rename", sessionId: "ses_1", speaker: 1, name: "Ana" };
    expect(await service.handle(rename)).toMatchObject({ ok: false, code: "SPEAKERS_MISSING" });
    await service.handle(start);
    await service.idle();
    expect(await service.handle({ ...rename, speaker: 7 })).toMatchObject({ ok: false, code: "SPEAKERS_MISSING" });
    expect(await service.handle(rename)).toMatchObject({ ok: true });
    await service.handle({ ...rename, name: "Ana M." });
    expect((await store.get("ses_1"))!.speakers!.renames.map((r) => r.name)).toEqual(["Ana", "Ana M."]);

    const suggested = await service.handle({ type: "speakers.suggest", sessionId: "ses_1", expectedNames: ["Boro"] });
    expect(suggested).toMatchObject({ ok: true, suggestions: [{ speaker: 2, name: "Boro" }] });
    expect(suggested.ok && suggested.suggestions).toHaveLength(1);
    expect(asked).toEqual({ who: ["Speaker 1"], speakers: [1, 2], expectedNames: ["Boro"] });
    expect((await store.get("ses_1"))!.speakers!.renames).toHaveLength(2);

    await service.handle({ ...start, expected: 1 });
    await service.idle();
    expect((await store.get("ses_1"))!.speakers!.renames).toEqual([{ speaker: 1, name: "Ana M.", at: 5 }]);
  });

  it("remembers named voices when asked, and recognises them", async () => {
    const { service, store } = await setup(new TwoPeople());
    await service.handle(start);
    await service.idle();
    const recognize = { type: "speakers.recognize", sessionId: "ses_1" };
    expect(await service.handle(recognize)).toMatchObject({ ok: true, matches: [] });
    await service.handle({ type: "speakers.rename", sessionId: "ses_1", speaker: 2, name: "Boro" });
    expect(book).toBeUndefined();
    expect(await service.handle({ type: "speakers.remember", sessionId: "ses_1" })).toMatchObject({ ok: true });
    expect(book!.people).toMatchObject([{ name: "Boro", analyzer: "fake", sessionIds: ["ses_1"], speechMs: 18_000 }]);
    expect(await service.handle(recognize)).toMatchObject({ ok: true, matches: [{ speaker: 2, name: "Boro", confident: true }] });
    // Recognising names nobody by itself.
    expect((await store.get("ses_1"))!.speakers!.renames).toHaveLength(1);
    // A voice from another model can't be compared.
    book = { schemaVersion: 1, people: book!.people.map((p) => ({ ...p, analyzer: "other" })) };
    expect(await service.handle(recognize)).toMatchObject({ ok: true, matches: [] });
  });

  it("suggests nothing without an Anthropic key", async () => {
    const { service } = await setup(new TwoPeople());
    await service.handle(start);
    await service.idle();
    expect(await service.handle({ type: "speakers.suggest", sessionId: "ses_1", expectedNames: [] })).toMatchObject({ ok: false, code: "SUMMARY_UNAVAILABLE" });
  });

  it("continues after a failure and reports it by code", async () => {
    const first = await setup(new TwoPeople((n) => { if (n === 2) throw new Error("crash"); }));
    await first.service.handle(start);
    await first.service.idle();
    expect(await first.service.handle(status)).toMatchObject({ ok: true, status: { state: "partial", lastError: "SPEAKERS_FAILED" } });
    const again = new TwoPeople();
    const second = await setup(again);
    await second.service.handle(start);
    await second.service.idle();
    expect(again.calls).toBe(1);
    expect(await second.service.handle(status)).toMatchObject({ ok: true, status: { state: "done" } });
  });

  it("stops at once, by closing the worker", async () => {
    let die!: (e: Error) => void;
    let reached!: () => void;
    const busy = new Promise<void>((r) => (reached = r));
    const analyzer = new TwoPeople(() => new Promise<void>((_, reject) => { die = reject; reached(); }));
    const { service } = await setup(analyzer, { open: async () => ({ analyzer, close: () => die(new Error("killed")) }) });
    await service.handle(start);
    await busy;
    const r = await service.handle({ type: "speakers.stop", sessionId: "ses_1" });
    expect(r).toMatchObject({ ok: true, status: { state: "ready" } });
    expect(r.ok && r.status.lastError).toBeUndefined();
  });

  it("refuses by code what it can't do", async () => {
    const { service } = await setup(new TwoPeople(), {}, false);
    expect(await service.handle(start)).toMatchObject({ ok: false, code: "TRANSCRIPT_MISSING" });
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "none" } });
    expect(await service.handle({ ...start, expected: 0 })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await service.handle({ ...start, sessionId: "nope" })).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });
    const busy = await setup(new TwoPeople(), { isBusy: () => true });
    expect(await busy.service.handle(start)).toMatchObject({ ok: false, code: "TRANSCRIPTION_BUSY" });
    const live = await setup(new TwoPeople(), { activeSessionId: () => "ses_1" });
    expect(await live.service.handle(start)).toMatchObject({ ok: false, code: "RECORDING_NOT_FOUND" });
  });
});

describe("provisionSpeakerModels", () => {
  it("downloads what is missing, verified, and nothing twice", async () => {
    const body = Buffer.from("model");
    const pin = { url: "https://x/m", sizeBytes: body.length, sha256: createHash("sha256").update(body).digest("hex") };
    const models = { segmentation: { file: "a.onnx", pin }, embedding: { file: "b.onnx", pin } };
    let fetched = 0;
    const deps = { dir: join(root, "speakers"), exists: existsSync, models, fetch: (async () => { fetched++; return new Response(body); }) as typeof fetch };
    const progress: number[] = [];
    await provisionSpeakerModels(deps, (f) => progress.push(f));
    expect(progress.at(-1)).toBe(1);
    expect(await readFile(join(root, "speakers", "b.onnx"), "utf8")).toBe("model");
    await provisionSpeakerModels(deps, () => undefined);
    expect(fetched).toBe(2);
    const bad = { ...deps, dir: join(root, "bad"), models: { ...models, segmentation: { file: "a.onnx", pin: { ...pin, sha256: "0".repeat(64) } } } };
    expect(errorCode(await provisionSpeakerModels(bad, () => undefined).catch((e: unknown) => e))).toBe("WHISPER_DOWNLOAD_CORRUPT");
  });
});
