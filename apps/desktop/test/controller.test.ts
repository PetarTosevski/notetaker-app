import { describe, expect, it } from "vitest";
import { NotetakerEvent, type RecordingChunk, type RecordingPart, type Session } from "@notetaker/protocol";
import {
  builtInProfiles,
  FakeSttEngine,
  FakeSummarizer,
  InMemoryOutboxStore,
  InMemorySessionStore,
  IntegrationHost,
  ManualClock,
  NotetakerError,
  ProfileRegistry,
  SequentialIds,
  type SttEngine,
  type Summarizer,
} from "@notetaker/core";
import { FakeIntegration } from "@notetaker/core/testing";
import type { AudioTap } from "../src/main/audio-tap.js";
import { DesktopController, type RecordingSink } from "../src/main/controller.js";

function setup(makeEngine?: (engine?: string) => Promise<SttEngine>, summarizer?: Summarizer, audioTap?: AudioTap) {
  const events: NotetakerEvent[] = [];
  const clock = new ManualClock(1_000);
  const store = new InMemorySessionStore();
  const integration = new FakeIntegration();
  const integrations = new IntegrationHost({ integrations: [integration], outbox: new InMemoryOutboxStore(), clock, emit: (e) => events.push(e) });
  const recorded: RecordingChunk[] = [];
  /** What the recording store holds from earlier runs. */
  const stored = { parts: new Map<string, RecordingPart[]>(), trimsCleared: [] as string[], processing: new Set<string>() };
  const openParts = new Set<string>();
  const recordings: RecordingSink = {
    isOpen: (id) => openParts.has(id),
    write: async (c) => {
      recorded.push(c);
      if (c.last) openParts.delete(c.partId);
      else openParts.add(c.partId);
    },
    whenDrained: async () => undefined,
    close: async () => openParts.clear(),
    get: async (id) => stored.parts.get(id),
    clearTrim: async (id) => void stored.trimsCleared.push(id),
  };
  const controller = new DesktopController({
    recordings,
    isProcessing: (id) => stored.processing.has(id),
    makeSummarizer: async () => summarizer,
    ...(audioTap && { audioTap }),
    store,
    integrations,
    profiles: new ProfileRegistry(builtInProfiles),
    notesIntervalMs: 60_000,
    makeEngine:
      makeEngine ??
      (async () => new FakeSttEngine([{ text: "Hello from the mic.", startMs: 100, endMs: 900 }])),
    clock,
    ids: new SequentialIds(),
    emit: (e) => events.push(NotetakerEvent.parse(e)),
  });
  return { controller, events, clock, store, integration, recorded, stored };
}

const chunk = (ms = 100) => ({ channel: "mic", sampleRate: 16_000, samples: new Int16Array(16 * ms) });

async function started(c: DesktopController) {
  const r = await c.command({ type: "session.start", title: "Standup", languages: ["mk", "en"] });
  if (!r.ok) throw new Error(r.code);
  return r.session;
}

describe("record-only sessions", () => {
  const part = (sessionId: string, seq: number, last = false) => ({ sessionId, channel: "mic", partId: "p1", seq, startedAt: 1_000, data: new Uint8Array([1]), last });

  it("records without a speech engine or a summarizer", async () => {
    const { controller, events, recorded } = setup(
      async () => Promise.reject(new NotetakerError("STT_ENGINE_MISSING")),
      new FakeSummarizer(),
    );
    const r = await controller.command({ type: "session.start", liveTranscript: false });
    if (!r.ok) throw new Error(r.code);
    expect(r.session).toMatchObject({ status: "recording", sttEngine: "none" });
    expect(controller.isRecording).toBe(true);
    expect(await controller.recordingChunk(part(r.session.id, 0))).toEqual({ ok: true });
    expect(await controller.command({ type: "session.stop", sessionId: r.session.id })).toMatchObject({ ok: true, session: { status: "done" } });
    // The window's last audio trails the stop.
    expect(await controller.recordingChunk(part(r.session.id, 1, true))).toEqual({ ok: true });
    await controller.settled();
    expect(recorded.map((c) => c.seq)).toEqual([0, 1]);
    expect(events.map((e) => e.type)).toEqual(["session.started", "session.finalizing", "session.ended"]);
    expect(controller.isRecording).toBe(false);
  });

  it("hands the running session to a window that loads again", async () => {
    const { controller, recorded } = setup();
    expect(await controller.attach()).toBeUndefined();
    const r = await controller.command({ type: "session.start", title: "Game", liveTranscript: false });
    if (!r.ok) throw new Error(r.code);
    await controller.recordingChunk(part(r.session.id, 0));
    await controller.command({ type: "session.pause", sessionId: r.session.id });
    expect(await controller.attach()).toMatchObject({ session: { id: r.session.id, title: "Game", status: "paused" }, segments: [] });
    // The old window's part is finished; the new window records a new one.
    await controller.command({ type: "session.resume", sessionId: r.session.id });
    expect(await controller.recordingChunk({ ...part(r.session.id, 0), partId: "p2" })).toEqual({ ok: true });
    expect(recorded.map((c) => c.partId)).toEqual(["p1", "p2"]);
    await controller.command({ type: "session.stop", sessionId: r.session.id });
    expect(await controller.attach()).toBeUndefined();
  });

  it("refuses invalid chunks, other sessions, and new parts after the end", async () => {
    const { controller, recorded } = setup();
    const { id } = await started(controller);
    expect(await controller.recordingChunk({ ...part(id, 0), data: "x" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await controller.recordingChunk({ ...part(id, 0), data: new Uint8Array() })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await controller.recordingChunk(part("ses_other", 0))).toMatchObject({ ok: false, code: "SESSION_NOT_RECORDING" });
    await controller.command({ type: "session.stop", sessionId: id });
    expect(await controller.recordingChunk(part(id, 0))).toMatchObject({ ok: false, code: "SESSION_NOT_RECORDING" });
    expect(recorded).toEqual([]);
  });
});

describe("DesktopController", () => {
  it("runs a session from start to stop and forwards its events", async () => {
    const { controller, events } = setup();
    const session = await started(controller);
    expect(session).toMatchObject({ title: "Standup", status: "recording", channels: ["mic"], languages: ["mk", "en"] });

    for (let i = 0; i < 10; i++) expect(controller.audio(chunk())).toBe(true);
    const stop = await controller.command({ type: "session.stop", sessionId: session.id });

    expect(stop).toMatchObject({ ok: true, session: { status: "done" } });
    expect(events.map((e) => e.type)).toEqual([
      "session.started",
      "segment.partial",
      "segment.final",
      "session.finalizing",
      "session.ended",
    ]);
  });

  it("builds the live engine that was asked for, and none when only recording", async () => {
    const asked: (string | undefined)[] = [];
    const make = async (engine?: string) => {
      asked.push(engine);
      if (engine === "nowhere") throw new NotetakerError("INPUT_INVALID");
      return new FakeSttEngine([]);
    };
    const { controller } = setup(make);
    const run = async (command: object) => {
      const result = await controller.command({ type: "session.start", ...command });
      if (result.ok) await controller.command({ type: "session.stop", sessionId: result.session.id });
      return result;
    };
    expect(await run({ liveEngine: "soniox" })).toMatchObject({ ok: true, session: { sttEngine: "fake" } });
    expect(await run({})).toMatchObject({ ok: true });
    expect(await run({ liveTranscript: false, liveEngine: "soniox" })).toMatchObject({ ok: true, session: { sttEngine: "none" } });
    expect(asked).toEqual(["soniox", undefined]);
    expect(await run({ liveEngine: "nowhere" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await run({ liveEngine: "Not An Id" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
  });

  it("has the live transcript try again on command, and stores the stretch that got no text", async () => {
    let cb!: Parameters<SttEngine["open"]>[1];
    let retries = 0;
    const engine: SttEngine = { id: "cloud", open: async (_o, callbacks) => ((cb = callbacks), { push() {}, flush: async () => {}, close: async () => {}, retry: () => void retries++ }) };
    const { controller, events, store } = setup(async () => engine);
    const session = await started(controller);
    expect(await controller.command({ type: "transcript.retry", sessionId: "ses_other" })).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });
    expect(await controller.command({ type: "transcript.retry", sessionId: session.id })).toMatchObject({ ok: true, session: { status: "recording" } });
    expect(retries).toBe(1);
    cb.onGap!({ channel: "mic", startMs: 2_000, endMs: 95_000 });
    expect(events.filter((e) => e.type === "transcript.gap")).toMatchObject([{ sessionId: session.id, gap: { startMs: 2_000, endMs: 95_000 } }]);
    await controller.command({ type: "session.stop", sessionId: session.id });
    await controller.settled();
    expect((await store.get(session.id))?.gaps).toEqual([{ channel: "mic", startMs: 2_000, endMs: 95_000 }]);

    // The engine on this laptop never gives up, so there is nothing to try again.
    const local = setup();
    const other = await started(local.controller);
    expect(await local.controller.command({ type: "transcript.retry", sessionId: other.id })).toMatchObject({ ok: false, code: "STT_RETRY_UNSUPPORTED" });
  });

  it("pauses and resumes; paused audio is accepted but not transcribed", async () => {
    const { controller, events } = setup();
    const { id } = await started(controller);
    expect(await controller.command({ type: "session.pause", sessionId: id })).toMatchObject({ ok: true, session: { status: "paused" } });
    for (let i = 0; i < 10; i++) controller.audio(chunk());
    expect(events.some((e) => e.type === "segment.final")).toBe(false);
    expect(await controller.command({ type: "session.resume", sessionId: id })).toMatchObject({ ok: true, session: { status: "recording" } });
  });

  it("rejects invalid commands and unknown sessions by code", async () => {
    const { controller } = setup();
    expect(await controller.command({ type: "session.explode" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await controller.command({ type: "session.start", languages: ["not a code"] })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await controller.command({ type: "session.stop", sessionId: "ses_x" })).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });
  });

  it("allows one running session at a time, and a new one after it ends", async () => {
    const { controller } = setup();
    const first = await started(controller);
    expect(await controller.command({ type: "session.start" })).toMatchObject({ ok: false, code: "SESSION_ALREADY_ACTIVE" });
    await controller.command({ type: "session.stop", sessionId: first.id });
    const second = await started(controller);
    expect(second.id).not.toBe(first.id);
  });

  it("refuses a second start while the engine is still starting", async () => {
    let release!: () => void;
    const { controller } = setup(async () => {
      await new Promise<void>((r) => (release = r));
      return new FakeSttEngine([]);
    });
    const first = controller.command({ type: "session.start" });
    expect(await controller.command({ type: "session.start" })).toMatchObject({ ok: false, code: "SESSION_ALREADY_ACTIVE" });
    release();
    expect(await first).toMatchObject({ ok: true });
  });

  it("reports a missing engine as is, and other engine failures as STT_OPEN_FAILED", async () => {
    const missing = setup(async () => Promise.reject(new NotetakerError("STT_ENGINE_MISSING")));
    expect(await missing.controller.command({ type: "session.start" })).toMatchObject({ ok: false, code: "STT_ENGINE_MISSING" });

    const crashed = setup(async () => Promise.reject(new Error("whisper-server exited with code 1")));
    expect(await crashed.controller.command({ type: "session.start" })).toMatchObject({ ok: false, code: "STT_OPEN_FAILED" });
    // The failed start doesn't block the next one.
    expect(await crashed.controller.command({ type: "session.start" })).toMatchObject({ ok: false, code: "STT_OPEN_FAILED" });
  });

  it("refuses an unknown language code without creating a session, and starts after a fix", async () => {
    const { controller } = setup(async () => Object.assign(new FakeSttEngine([]), { languages: ["en", "mk"] }));
    expect(await controller.command({ type: "session.start", languages: ["eng", "mk"] })).toMatchObject({ ok: false, code: "STT_LANGUAGE_UNSUPPORTED" });
    expect(await controller.command({ type: "session.start", languages: ["en", "mk"] })).toMatchObject({ ok: true });
  });

  it("copies accepted audio to the audio tap and finishes it when the session ends", async () => {
    const tapped: string[] = [];
    let closed = 0;
    const tap: AudioTap = {
      push: (id, c) => tapped.push(`${id}:${c.samples.length}`),
      close: async () => {
        closed += 1;
      },
    };
    const { controller } = setup(undefined, undefined, tap);
    expect(controller.audio(chunk())).toBe(false); // no session: not tapped
    const session = await started(controller);
    controller.audio(chunk());
    controller.audio({ channel: "mic", sampleRate: 8_000, samples: new Int16Array(800) }); // dropped: not tapped
    await controller.command({ type: "session.stop", sessionId: session.id });
    expect(tapped).toEqual([`${session.id}:1600`]);
    expect(closed).toBe(1);
    await controller.shutdown();
    expect(closed).toBe(2);
  });

  it("drops audio that is invalid, at the wrong rate, for another channel, or without a session", async () => {
    const { controller } = setup();
    expect(controller.audio(chunk())).toBe(false);
    await started(controller);
    expect(controller.audio({ ...chunk(), samples: [1, 2, 3] })).toBe(false);
    expect(controller.audio({ ...chunk(), sampleRate: 48_000 })).toBe(false);
    expect(controller.audio({ ...chunk(), channel: "system" })).toBe(false);
    expect(controller.audio(chunk())).toBe(true);
  });

  it("stops the running session on shutdown, keeping its last sentence", async () => {
    const { controller, events } = setup();
    await started(controller);
    for (let i = 0; i < 3; i++) controller.audio(chunk()); // the sentence is in progress
    await controller.shutdown();
    expect(events.map((e) => e.type)).toContain("segment.final");
    expect(events.at(-1)?.type).toBe("session.ended");
    await controller.shutdown(); // nothing running: no-op
  });

  it("rejects an unknown profile before starting the engine", async () => {
    let engineStarted = false;
    const { controller } = setup(async () => {
      engineStarted = true;
      return new FakeSttEngine([]);
    });
    expect(await controller.command({ type: "session.start", profile: "standup" })).toMatchObject({ ok: false, code: "SUMMARY_PROFILE_UNKNOWN" });
    expect(engineStarted).toBe(false);
  });

  it("keeps rolling notes and writes a summary when a summarizer is set", async () => {
    const summarizer = new FakeSummarizer();
    const { controller, events, clock } = setup(undefined, summarizer);
    const { id } = await started(controller);
    for (let i = 0; i < 10; i++) controller.audio(chunk());
    clock.advance(60_000);
    await controller.tick();
    expect(events.filter((e) => e.type === "notes.updated")).toHaveLength(1);

    await controller.command({ type: "session.stop", sessionId: id });
    await controller.settled();
    expect(events.at(-1)).toMatchObject({ type: "summary.ready", summary: { overview: "1 note(s)." } });
  });

  it("retries a failed summary on command; without notes it says they're unavailable", async () => {
    const summarizer = new FakeSummarizer();
    const { controller, events } = setup(undefined, summarizer);
    const { id } = await started(controller);
    for (let i = 0; i < 10; i++) controller.audio(chunk());
    summarizer.failNext();
    await controller.command({ type: "session.stop", sessionId: id });
    await controller.settled();
    expect(events.at(-1)).toMatchObject({ type: "error", code: "SUMMARY_FAILED", fatal: false });

    expect(await controller.command({ type: "summary.retry", sessionId: id })).toMatchObject({ ok: true });
    await controller.settled();
    expect(events.at(-1)?.type).toBe("summary.ready");

    const off = setup();
    const s = await started(off.controller);
    expect(await off.controller.command({ type: "summary.retry", sessionId: s.id })).toMatchObject({ ok: false, code: "SUMMARY_UNAVAILABLE" });
    await off.controller.tick(); // no notes: no-op
  });

  it("stores every session and answers list/get queries", async () => {
    const { controller, events } = setup(undefined, new FakeSummarizer());
    const first = await started(controller);
    for (let i = 0; i < 10; i++) controller.audio(chunk());
    await controller.command({ type: "session.pause", sessionId: first.id });
    expect(await controller.query({ type: "sessions.get", sessionId: first.id })).toMatchObject({ ok: true, record: { session: { status: "paused" } } });
    await controller.command({ type: "session.resume", sessionId: first.id });
    await controller.command({ type: "session.stop", sessionId: first.id });
    await controller.settled();

    const got = await controller.query({ type: "sessions.get", sessionId: first.id });
    expect(got).toMatchObject({ ok: true, record: { session: { status: "done" }, segments: [{ text: "Hello from the mic." }], summary: { overview: "1 note(s)." } } });
    expect(await controller.query({ type: "sessions.list" })).toMatchObject({ ok: true, sessions: [{ id: first.id }] });
    expect(await controller.query({ type: "sessions.get", sessionId: "ses_missing" })).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });
    expect(await controller.query({ type: "sessions.drop" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("lists sessions with how far each has come, and what runs on one now", async () => {
    const { controller, store } = setup();
    const session = await started(controller);
    for (let i = 0; i < 10; i++) controller.audio(chunk());
    await controller.command({ type: "session.stop", sessionId: session.id });
    await controller.settled();
    await store.putSession({ ...session, id: "ses_bare", createdAt: 1 });
    expect(await controller.query({ type: "sessions.list" })).toMatchObject({
      ok: true,
      sessions: [{ id: session.id }, { id: "ses_bare" }],
      progress: [
        { sessionId: session.id, transcribed: true, summarized: false },
        { sessionId: "ses_bare", transcribed: false, summarized: false },
      ],
    });

    const busy = new DesktopController({
      recordings: { isOpen: () => false, write: async () => undefined, whenDrained: async () => undefined, close: async () => undefined, get: async () => undefined, clearTrim: async () => undefined },
      makeEngine: async () => new FakeSttEngine([]),
      makeSummarizer: async () => undefined,
      profiles: new ProfileRegistry(builtInProfiles),
      clock: new ManualClock(1),
      ids: new SequentialIds(),
      emit: () => undefined,
      store,
      running: (id) => (id === "ses_bare" ? { step: "transcript", progress: 0.25 } : undefined),
    });
    const listed = await busy.query({ type: "sessions.list" });
    expect(listed.ok && "progress" in listed && listed.progress).toEqual([
      { sessionId: session.id, transcribed: true, summarized: false },
      { sessionId: "ses_bare", transcribed: false, summarized: false, running: { step: "transcript", progress: 0.25 } },
    ]);
  });

  it("stores a failed session's final status", async () => {
    let cb!: Parameters<SttEngine["open"]>[1];
    const engine: SttEngine = {
      id: "flaky",
      open: async (_o, callbacks) => {
        cb = callbacks;
        return { push() {}, flush: async () => {}, close: async () => {} };
      },
    };
    const { controller, store } = setup(async () => engine);
    const { id } = await started(controller);
    cb.onError(new Error("whisper crashed"), true);
    await controller.settled();
    expect((await store.get(id))?.session.status).toBe("failed");
  });

  it("pushes a shared session to integrations through the outbox", async () => {
    const { controller, integration } = setup(undefined, new FakeSummarizer());
    const r = await controller.command({ type: "session.start", shareWith: ["fake"] });
    if (!r.ok) throw new Error(r.code);
    const { id } = r.session;
    expect(r.session.shareWith).toEqual(["fake"]);
    for (let i = 0; i < 10; i++) controller.audio(chunk());
    await controller.command({ type: "session.stop", sessionId: id });
    await controller.settled();
    await controller.tick();
    expect(integration.received.map((d) => d.kind)).toEqual(["session.start", "segments", "session.end", "summary"]);
  });

  it("keeps a session private by default and refuses unknown integrations", async () => {
    const { controller, integration } = setup();
    expect(await controller.command({ type: "session.start", shareWith: ["nope"] })).toMatchObject({ ok: false, code: "INTEGRATION_UNKNOWN" });
    const { id, shareWith } = await started(controller);
    expect(shareWith).toBeUndefined();
    await controller.command({ type: "session.stop", sessionId: id });
    await controller.settled();
    await controller.tick();
    expect(integration.calls).toEqual([]);
  });
});

describe("continuing an interrupted session", () => {
  /** A record-only session that was being recorded when the app died. */
  const interrupted: Session = { id: "ses_old", title: "Game night", profile: "ttrpg-session", status: "recording", channels: ["mic"], sttEngine: "none", languages: ["mk"], createdAt: 400, startedAt: 500 };
  const firstPart: RecordingPart = { id: "p0", channel: "mic", file: "mic-001.webm", startedAt: 500, status: "ready", durationMs: 300 };

  async function crashed() {
    const s = setup();
    await s.store.putSession(interrupted);
    s.stored.parts.set(interrupted.id, [firstPart]);
    return s;
  }

  it("goes on as the same session, on the same timeline, and takes new audio", async () => {
    const { controller, events, store, stored, clock, recorded } = await crashed();
    clock.advance(60_000);
    const r = await controller.command({ type: "session.continue", sessionId: interrupted.id });
    expect(r).toMatchObject({ ok: true, session: { id: "ses_old", status: "recording", title: "Game night", createdAt: 400, startedAt: 500, sttEngine: "none", languages: ["mk"] } });
    expect(events.map((e) => e.type)).toEqual(["session.started"]);
    expect(controller.activeSessionId).toBe("ses_old");
    expect(stored.trimsCleared).toEqual(["ses_old"]);

    const chunk = { sessionId: "ses_old", channel: "mic", partId: "p1", seq: 0, startedAt: clock.now(), data: new Uint8Array([1]), last: true };
    expect(await controller.recordingChunk(chunk)).toEqual({ ok: true });
    expect(recorded).toHaveLength(1);

    clock.advance(5_000);
    await controller.command({ type: "session.stop", sessionId: "ses_old" });
    await controller.settled();
    expect((await store.get("ses_old"))?.session).toMatchObject({ status: "done", startedAt: 500, endedAt: clock.now() });
    expect(await store.list(10)).toHaveLength(1);
  });

  it("refuses a session that ended, has a transcript, is being worked on, or stopped hours ago", async () => {
    const { controller, store, stored, clock } = await crashed();
    const refused = async () => controller.command({ type: "session.continue", sessionId: interrupted.id });
    expect(await controller.command({ type: "session.continue", sessionId: "ses_none" })).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });

    stored.processing.add(interrupted.id);
    expect(await refused()).toMatchObject({ ok: false, code: "SESSION_CANT_CONTINUE" });
    stored.processing.clear();

    await store.putSession({ ...interrupted, status: "done" });
    expect(await refused()).toMatchObject({ ok: false, code: "SESSION_CANT_CONTINUE" });
    await store.putSession({ ...interrupted, sttEngine: "whisper.cpp" });
    expect(await refused()).toMatchObject({ ok: false, code: "SESSION_CANT_CONTINUE" });
    await store.putSession(interrupted);

    // Three hours after the last audio (which ended at 800) it is over.
    clock.advance(3 * 3_600_000);
    expect(await refused()).toMatchObject({ ok: false, code: "SESSION_CANT_CONTINUE" });
    expect(stored.trimsCleared).toEqual([]);
    expect(controller.isRecording).toBe(false);
  });

  it("refuses while another session is running", async () => {
    const { controller } = await crashed();
    await started(controller);
    expect(await controller.command({ type: "session.continue", sessionId: interrupted.id })).toMatchObject({ ok: false, code: "SESSION_ALREADY_ACTIVE" });
  });
});
