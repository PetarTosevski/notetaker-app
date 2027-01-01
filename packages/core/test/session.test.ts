import { describe, expect, it } from "vitest";
import { NotetakerEvent, type NotetakerEventType } from "@notetaker/protocol";
import {
  canContinue,
  CONTINUE_WITHIN_MS,
  errorCode,
  NotetakerError,
  FakeSttEngine,
  ManualClock,
  RecordingSession,
  SequentialIds,
  type FakeUtterance,
  type SessionOptions,
  type SttEngine,
} from "../src/index.js";
import { silence } from "../src/testing/index.js";

const SCRIPT: FakeUtterance[] = [
  { text: "Welcome back.", startMs: 100, endMs: 900, speaker: "GM" },
  { text: "  I search the chest.  ", startMs: 1000, endMs: 1800, speaker: "Ana" },
  { text: "You find a silver key.", startMs: 2000, endMs: 3000, speaker: "GM" },
];

function setup(engine: SttEngine = new FakeSttEngine(SCRIPT), opts: Partial<SessionOptions> = {}) {
  const clock = new ManualClock(1_700_000_000_000);
  const session = new RecordingSession(
    { title: "Session 12", profile: "ttrpg-session", channels: ["mic"], ...opts },
    { engine, clock, ids: new SequentialIds() },
  );
  const events: NotetakerEvent[] = [];
  session.subscribe((e) => events.push(e));
  const types = () => events.map((e) => e.type);
  return { session, clock, events, types };
}

function feed(session: RecordingSession, ms: number) {
  for (const f of silence(ms)) session.pushAudio(f);
}

describe("RecordingSession", () => {
  it("runs idle → recording → finalizing → done and transcribes in order", async () => {
    const { session, events, types } = setup();
    expect(session.currentStatus).toBe("idle");

    await session.start();
    feed(session, 3000);
    await session.stop();

    expect(session.currentStatus).toBe("done");
    expect(types()[0]).toBe("session.started");
    expect(types().at(-2)).toBe("session.finalizing");
    expect(types().at(-1)).toBe("session.ended");

    const finals = session.transcript.all();
    expect(finals.map((s) => [s.seq, s.speaker, s.text])).toEqual([
      [0, "GM", "Welcome back."],
      [1, "Ana", "I search the chest."], // trimmed
      [2, "GM", "You find a silver key."],
    ]);
    // Every event matches the published protocol.
    for (const e of events) expect(() => NotetakerEvent.parse(e)).not.toThrow();
  });

  it("emits a partial before the final of the same utterance", async () => {
    const { session, types } = setup();
    await session.start();
    feed(session, 500);
    expect(types()).toContain<NotetakerEventType>("segment.partial");
    expect(types()).not.toContain<NotetakerEventType>("segment.final");
    expect(session.transcript.currentPartials()).toHaveLength(1);
  });

  it("keeps the sentence in progress on stop (flush)", async () => {
    const { session } = setup();
    await session.start();
    feed(session, 2500); // third utterance started, not finished
    await session.stop();
    expect(session.transcript.all().at(-1)?.text).toBe("You find a silver key.");
    expect(session.transcript.currentPartials()).toEqual([]);
  });

  it("drops audio while paused and continues after resume", async () => {
    const { session, types } = setup();
    await session.start();
    feed(session, 950);
    session.pause();
    feed(session, 5000); // ignored
    expect(session.transcript.all()).toHaveLength(1);
    session.resume();
    feed(session, 900);
    expect(session.transcript.all()).toHaveLength(2);
    expect(types()).toEqual(expect.arrayContaining(["session.paused", "session.resumed"]));
  });

  it("rejects invalid transitions with a code", async () => {
    const { session } = setup();
    expect(errorCode(catchSync(() => session.pause()))).toBe("SESSION_BAD_TRANSITION");
    expect(errorCode(catchSync(() => session.resume()))).toBe("SESSION_BAD_TRANSITION");
    await session.start();
    expect(errorCode(catchSync(() => session.resume()))).toBe("SESSION_BAD_TRANSITION");
    expect(errorCode(await catchAsync(() => session.start()))).toBe("SESSION_BAD_TRANSITION");
    await session.stop();
    expect(errorCode(await catchAsync(() => session.stop()))).toBe("SESSION_BAD_TRANSITION");
  });

  it("refuses audio when not recording, and audio for a channel it doesn't record", async () => {
    const { session } = setup();
    expect(errorCode(catchSync(() => feed(session, 100)))).toBe("SESSION_NOT_RECORDING");
    await session.start();
    const sys = silence(100, { channel: "system" })[0]!;
    expect(errorCode(catchSync(() => session.pushAudio(sys)))).toBe("STT_BAD_CHANNEL");
  });

  it("refuses language codes the engine doesn't know, before anything happens", () => {
    const engine: SttEngine = { id: "fake", languages: ["en", "mk"], open: () => Promise.reject(new Error("unused")) };
    expect(errorCode(catchSync(() => setup(engine, { languages: ["eng", "mk"] })))).toBe("STT_LANGUAGE_UNSUPPORTED");
    expect(setup(engine, { languages: ["mk"] }).session.currentStatus).toBe("idle");
    expect(setup(new FakeSttEngine(SCRIPT), { languages: ["anything"] }).session.currentStatus).toBe("idle");
  });

  it("fails the session with STT_OPEN_FAILED when the engine can't start", async () => {
    const broken: SttEngine = { id: "broken", open: () => Promise.reject(new Error("no model")) };
    const { session, events } = setup(broken);
    expect(errorCode(await catchAsync(() => session.start()))).toBe("STT_OPEN_FAILED");
    expect(session.currentStatus).toBe("failed");
    expect(events.at(-1)).toMatchObject({ type: "error", code: "STT_OPEN_FAILED", fatal: true });
  });

  it("fails on a fatal engine error and reports non-fatal ones without stopping", async () => {
    let cb!: Parameters<SttEngine["open"]>[1];
    const engine: SttEngine = {
      id: "flaky",
      open: async (_o, callbacks) => {
        cb = callbacks;
        return { push() {}, flush: async () => {}, close: async () => {} };
      },
    };
    const { session, events } = setup(engine);
    await session.start();
    cb.onError(new Error("hiccup"), false);
    expect(session.currentStatus).toBe("recording");
    cb.onError(new Error("gone"), true);
    expect(session.currentStatus).toBe("failed");
    expect(events.filter((e) => e.type === "error").map((e) => e.type === "error" && e.fatal)).toEqual([false, true]);
  });

  it("names a non-fatal engine error by the engine's own code, and goes on recording", async () => {
    let cb!: Parameters<SttEngine["open"]>[1];
    const engine: SttEngine = { id: "cloud", open: async (_o, callbacks) => ((cb = callbacks), { push() {}, flush: async () => {}, close: async () => {} }) };
    const { session, events } = setup(engine);
    await session.start();
    cb.onError(new NotetakerError("STT_NO_CREDIT"), false);
    expect(session.currentStatus).toBe("recording");
    expect(events.filter((e) => e.type === "error")).toMatchObject([{ code: "STT_NO_CREDIT", fatal: false }]);
  });

  it("says which stretch got no live text as an event of its own, and asks the engine to try again", async () => {
    let cb!: Parameters<SttEngine["open"]>[1];
    let retries = 0;
    const engine: SttEngine = { id: "cloud", open: async (_o, callbacks) => ((cb = callbacks), { push() {}, flush: async () => {}, close: async () => {}, retry: () => void retries++ }) };
    const { session, events } = setup(engine);
    expect(() => session.retryTranscript()).toThrowError(expect.objectContaining({ code: "SESSION_NOT_RECORDING" }));
    await session.start();
    cb.onError(new NotetakerError("STT_STREAM_FAILED"), false);
    session.retryTranscript();
    session.pause();
    session.retryTranscript();
    expect(retries).toBe(2);
    session.resume();
    cb.onGap!({ channel: "mic", startMs: 1_000.4, endMs: 61_000.6 });
    // A stretch with no length is no gap.
    cb.onGap!({ channel: "mic", startMs: 5_000, endMs: 5_000 });
    const gaps = events.filter((e) => e.type === "transcript.gap");
    expect(gaps).toMatchObject([{ gap: { channel: "mic", startMs: 1_000, endMs: 61_001 } }]);
    expect(NotetakerEvent.safeParse(gaps[0]).success).toBe(true);
    // The transcript itself has no line for it.
    expect(session.transcript.nextSeq).toBe(0);
    expect(session.currentStatus).toBe("recording");
    await session.stop();
    cb.onGap!({ channel: "mic", startMs: 70_000, endMs: 80_000 });
    expect(events.filter((e) => e.type === "transcript.gap")).toHaveLength(1);
    expect(() => session.retryTranscript()).toThrowError(expect.objectContaining({ code: "SESSION_NOT_RECORDING" }));
  });

  it("can't ask an engine that never gives up to try again", async () => {
    const { session } = setup();
    await session.start();
    expect(() => session.retryTranscript()).toThrowError(expect.objectContaining({ code: "STT_RETRY_UNSUPPORTED" }));
    // Nor a session that only records.
    const recordOnly = new RecordingSession({ title: "T", profile: "meeting", channels: ["mic"] }, { clock: new ManualClock(1), ids: new SequentialIds() });
    await recordOnly.start();
    expect(() => recordOnly.retryTranscript()).toThrowError(expect.objectContaining({ code: "STT_RETRY_UNSUPPORTED" }));
  });

  it("stamps events with the injected clock and snapshot times", async () => {
    const { session, clock, events } = setup();
    await session.start();
    clock.advance(60_000);
    await session.stop();
    const ended = events.at(-1);
    expect(ended?.type).toBe("session.ended");
    if (ended?.type !== "session.ended") return;
    expect(ended.session.endedAt! - ended.session.startedAt!).toBe(60_000);
    expect(ended.at).toBe(clock.now());
  });

  it("keeps delivering to other listeners when one throws", async () => {
    const { session, events } = setup();
    session.subscribe(() => {
      throw new Error("bad listener");
    });
    const swallowed = captureUncaught();
    await session.start();
    await Promise.resolve();
    expect(events).toHaveLength(1);
    expect(swallowed.restore()).toHaveLength(1);
  });

  it("passes languages to the engine and records them on the session and segments", async () => {
    let seen: string[] | undefined;
    const engine: SttEngine = {
      id: "lang",
      open: async (o, cb) => {
        seen = o.languages;
        return {
          push: () => cb.onResult({ channel: "mic", text: "Здраво", startMs: 0, endMs: 100, isFinal: true, language: "mk" }),
          flush: async () => {},
          close: async () => {},
        };
      },
    };
    const { session, events } = setup(engine, { languages: ["mk", "en"] });
    await session.start();
    feed(session, 100);
    expect(seen).toEqual(["mk", "en"]);
    expect(session.snapshot().languages).toEqual(["mk", "en"]);
    expect(session.transcript.all()[0]?.language).toBe("mk");
    for (const e of events) expect(() => NotetakerEvent.parse(e)).not.toThrow();
  });

  it("records the engine's model, and leaves it out when the engine has none", () => {
    const base = new FakeSttEngine(SCRIPT);
    const withModel: SttEngine = { id: base.id, model: "large-v3-turbo-q5_0", open: (o, cb) => base.open(o, cb) };
    expect(setup(withModel).session.snapshot()).toMatchObject({ sttEngine: base.id, sttModel: "large-v3-turbo-q5_0" });
    expect(setup().session.snapshot()).not.toHaveProperty("sttModel");
  });

  it("unsubscribes", async () => {
    const { session } = setup();
    const seen: string[] = [];
    const off = session.subscribe((e) => seen.push(e.type));
    off();
    await session.start();
    expect(seen).toEqual([]);
  });
});

function catchSync(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected a throw");
}

async function catchAsync(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

/** Collects errors rethrown from microtasks (listener failures). */
function captureUncaught() {
  const errors: unknown[] = [];
  const handler = (e: unknown) => errors.push(e);
  process.on("uncaughtException", handler);
  return {
    restore() {
      process.off("uncaughtException", handler);
      return errors;
    },
  };
}

describe("continuing an interrupted session", () => {
  it("keeps the stored session's id and start, so new audio lands on the same timeline", async () => {
    const clock = new ManualClock(90_000);
    const session = new RecordingSession(
      { title: "Session 12", profile: "ttrpg-session", channels: ["mic"], continues: { id: "ses_old", createdAt: 1_000, startedAt: 2_000 } },
      { clock, ids: new SequentialIds() },
    );
    const events: NotetakerEvent[] = [];
    session.subscribe((e) => events.push(e));
    await session.start();
    clock.advance(10_000);
    await session.stop();
    expect(session.id).toBe("ses_old");
    expect(events.map((e) => e.type)).toEqual(["session.started", "session.finalizing", "session.ended"]);
    expect(events.every((e) => e.sessionId === "ses_old")).toBe(true);
    expect(session.snapshot()).toMatchObject({ id: "ses_old", status: "done", createdAt: 1_000, startedAt: 2_000, endedAt: 100_000 });
  });

  it("can go on only when the session never ended, has no transcript, and its last audio is recent", () => {
    const session = { status: "recording", sttEngine: "none", createdAt: 1_000, startedAt: 2_000 } as const;
    const parts = [{ startedAt: 2_000, durationMs: 60_000 }, { startedAt: 70_000, durationMs: 30_000 }];
    const lastAudio = 100_000;
    expect(canContinue(session, parts, lastAudio + CONTINUE_WITHIN_MS)).toBe(true);
    expect(canContinue(session, parts, lastAudio + CONTINUE_WITHIN_MS + 1)).toBe(false);
    // Nothing was recorded before the crash: the start counts.
    expect(canContinue(session, [], 2_000 + CONTINUE_WITHIN_MS)).toBe(true);
    expect(canContinue(session, [], 2_000 + CONTINUE_WITHIN_MS + 1)).toBe(false);
    // A part the crash cut off has no length yet.
    expect(canContinue(session, [{ startedAt: 2_000 }], 3_000)).toBe(true);
    expect(canContinue({ ...session, status: "paused" }, parts, lastAudio)).toBe(true);
    expect(canContinue({ ...session, status: "done" }, parts, lastAudio)).toBe(false);
    expect(canContinue({ ...session, status: "failed" }, parts, lastAudio)).toBe(false);
    expect(canContinue({ ...session, sttEngine: "whisper.cpp" }, parts, lastAudio)).toBe(false);
  });
});
