import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeTranscriptRepairer, ManualClock, NotetakerError, REPAIR_CHUNK_LINES, type TranscriptRepairer } from "@notetaker/core";
import { RepairStatus, type Session } from "@notetaker/protocol";
import { FileSessionStore } from "../src/main/file-session-store.js";
import { RepairService, type RepairServiceDeps } from "../src/main/repair-service.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "repair-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const session: Session = { id: "ses_1", title: "Game", profile: "ttrpg-session", status: "done", channels: ["mic"], sttEngine: "whisper-local", languages: ["mk"], createdAt: 0 };
const LINES = REPAIR_CHUNK_LINES * 3;
/** Every line whose number divides by 10 gets a correction. */
const fixer = () => new FakeTranscriptRepairer((l) => (l.seq % 10 === 0 ? `${l.text} поправен` : undefined));

async function setup(makeRepairer: RepairServiceDeps["makeRepairer"], over: Partial<RepairServiceDeps> = {}) {
  const store = new FileSessionStore(root);
  await store.putSession(session);
  for (let i = 0; i < LINES; i++) await store.appendSegment({ id: `g${i}`, sessionId: "ses_1", seq: i, channel: "mic", text: `ред ${i}`, startMs: i * 1_000, endMs: i * 1_000 + 900 });
  await store.putSpeakers({ sessionId: "ses_1", createdAt: 0, turns: [{ channel: "mic", startMs: 0, endMs: 1_900, speaker: 1 }], renames: [{ speaker: 1, name: "Ана", at: 0 }] });
  const clock = new ManualClock(50);
  const published: RepairStatus[] = [];
  const service = new RepairService({ root, store, clock, activeSessionId: () => undefined, isBusy: () => false, glossary: async () => ["Black Mire"], makeRepairer, publish: (s) => published.push(RepairStatus.parse(s)), warn: () => undefined, ...over });
  return { service, store, clock, published };
}
const start = { type: "repair.start", sessionId: "ses_1" };
const status = { type: "repair.status", sessionId: "ses_1" };
const stop = { type: "repair.stop", sessionId: "ses_1" };

describe("RepairService", () => {
  it("stores the corrected lines next to the transcript, which stays as it was heard", async () => {
    const repairer = fixer();
    const { service, store, published } = await setup(async () => repairer);
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "ready" } });
    expect(await service.handle(start)).toMatchObject({ ok: true, status: { state: "running" } });
    await service.idle();

    const record = (await store.get("ses_1"))!;
    expect(record.repair).toMatchObject({ sessionId: "ses_1", model: "fake-repairer", createdAt: 50 });
    expect(record.repair!.lines).toHaveLength(LINES / 10);
    expect(record.repair!.lines[1]).toEqual({ id: "g10", text: "ред 10 поправен" });
    expect(record.segments[10]!.text).toBe("ред 10");
    expect(repairer.requests).toHaveLength(3);
    expect(repairer.requests[0]!.glossary).toEqual(["Black Mire"]);
    expect(published.at(-1)).toEqual({ sessionId: "ses_1", state: "done", progress: 1, changed: LINES / 10 });
    expect(published.some((s) => s.state === "running" && s.progress > 0 && s.progress < 1)).toBe(true);
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "done", changed: LINES / 10 } });
  });

  it("goes on after a failure where it was, and says so in between", async () => {
    const failing = fixer();
    failing.failAt = 2;
    let repairer: TranscriptRepairer = failing;
    const { service, store } = await setup(async () => repairer);
    await service.handle(start);
    await service.idle();
    expect((await store.get("ses_1"))!.repair).toBeUndefined();
    const between = await service.handle(status);
    expect(between).toMatchObject({ ok: true, status: { state: "partial", lastError: "REPAIR_FAILED" } });
    const kept = between.ok ? Math.round(between.status.progress * 3) : 0;
    expect(kept).toBeGreaterThan(0);

    const again = fixer();
    repairer = again;
    await service.handle(start);
    await service.idle();
    expect(again.requests).toHaveLength(3 - kept);
    expect((await store.get("ses_1"))!.repair!.lines).toHaveLength(LINES / 10);
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "done" } });
  });

  it("stops on request and keeps the repair it had", async () => {
    let release = () => undefined as void;
    const slow: TranscriptRepairer = {
      model: "slow",
      repair: () => new Promise((resolve) => (release = () => resolve([]))),
    };
    const { service, store } = await setup(async () => slow);
    await store.putRepair({ sessionId: "ses_1", lines: [{ id: "g1", text: "порано" }], model: "old", createdAt: 1 });
    await service.handle(start);
    const stopping = service.handle(stop);
    release();
    expect(await stopping).toMatchObject({ ok: true, status: { changed: 1 } });
    expect((await store.get("ses_1"))!.repair).toMatchObject({ model: "old" });
  });

  it("makes it again from the lines as heard, with new requests", async () => {
    const first = fixer();
    let repairer: TranscriptRepairer = first;
    const { service, store, clock } = await setup(async () => repairer);
    await service.handle(start);
    await service.idle();
    const second = new FakeTranscriptRepairer((l) => (l.seq === 3 ? "друг обид" : undefined));
    repairer = second;
    clock.advance(10);
    await service.handle(start);
    await service.idle();
    expect(second.requests).toHaveLength(3);
    expect((await store.get("ses_1"))!.repair).toMatchObject({ lines: [{ id: "g3", text: "друг обид" }], createdAt: 60 });
  });

  it("refuses by code: no key, busy, no transcript, unknown session, bad input", async () => {
    const { service, store } = await setup(async () => undefined);
    expect(await service.handle(start)).toMatchObject({ ok: false, code: "SUMMARY_UNAVAILABLE" });
    expect(await service.handle({ type: "repair.start", sessionId: "nope" })).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });
    expect(await service.handle({ type: "repair.explode" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    await store.putSession({ ...session, id: "ses_empty" });
    expect(await service.handle({ type: "repair.start", sessionId: "ses_empty" })).toMatchObject({ ok: false, code: "TRANSCRIPT_MISSING" });
    expect(await service.handle({ type: "repair.status", sessionId: "ses_empty" })).toMatchObject({ ok: true, status: { state: "none" } });

    const busy = await setup(async () => fixer(), { isBusy: () => true });
    expect(await busy.service.handle(start)).toMatchObject({ ok: false, code: "TRANSCRIPTION_BUSY" });

    let release = () => undefined as void;
    const one = await setup(async () => ({ model: "slow", repair: () => new Promise((resolve) => (release = () => resolve([]))) }));
    await one.service.handle(start);
    expect(await one.service.handle(start)).toMatchObject({ ok: false, code: "REPAIR_BUSY" });
    release();
    await one.service.shutdown();
  });

  it("reports a rejected key by its code", async () => {
    const { service } = await setup(async () => ({ model: "m", repair: async () => Promise.reject(new NotetakerError("SUMMARY_KEY_INVALID")) }));
    await service.handle(start);
    await service.idle();
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { lastError: "SUMMARY_KEY_INVALID" } });
  });
});
