import { describe, expect, it } from "vitest";
import { NotetakerEvent } from "@notetaker/protocol";
import { FakeSttEngine, ManualClock, NotetakerError, SequentialIds, type SttEngine } from "@notetaker/core";
import { DesktopController } from "../src/main/controller.js";

function setup(makeEngine?: () => Promise<SttEngine>) {
  const events: NotetakerEvent[] = [];
  const controller = new DesktopController({
    makeEngine:
      makeEngine ??
      (async () => new FakeSttEngine([{ text: "Hello from the mic.", startMs: 100, endMs: 900 }])),
    clock: new ManualClock(1_000),
    ids: new SequentialIds(),
    emit: (e) => events.push(NotetakerEvent.parse(e)),
  });
  return { controller, events };
}

const chunk = (ms = 100) => ({ channel: "mic", sampleRate: 16_000, samples: new Int16Array(16 * ms) });

async function started(c: DesktopController) {
  const r = await c.command({ type: "session.start", title: "Standup", languages: ["mk", "en"] });
  if (!r.ok) throw new Error(r.code);
  return r.session;
}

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
});
