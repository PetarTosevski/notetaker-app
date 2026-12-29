import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { builtInProfiles, ManualClock, NotetakerError, ProfileRegistry, type RecordingSummarizer, type SpokenLine } from "@notetaker/core";
import { SummaryStatus, type Session } from "@notetaker/protocol";
import { FileSessionStore } from "../src/main/file-session-store.js";
import { SummaryService, type SummaryServiceDeps } from "../src/main/summary-service.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "summary-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const session: Session = { id: "ses_1", title: "Game", profile: "ttrpg-session", status: "done", channels: ["mic"], sttEngine: "whisper-local", languages: ["mk"], createdAt: 0 };

class Scripted implements RecordingSummarizer {
  calls: string[] = [];
  who: string[] = [];
  constructor(readonly model = "sonnet", private readonly on: (call: string) => void | Promise<void> = () => undefined) {}
  private async step(name: string) {
    this.calls.push(name);
    await this.on(name);
  }
  async outline({ lines }: { lines: readonly SpokenLine[] }) {
    this.who = lines.map((l) => l.who);
    await this.step("outline");
    return [{ title: "One", firstId: "g0" }, { title: "Two", firstId: "g2" }];
  }
  async chapter({ index }: { index: number }) {
    await this.step(`chapter ${index}`);
    return { brief: `b${index}`, details: [], sections: [] };
  }
  async whole() {
    await this.step("whole");
    return { keynote: "K", overview: "O", sections: [] };
  }
}

async function setup(makeSummarizer: SummaryServiceDeps["makeSummarizer"], over: Partial<SummaryServiceDeps> = {}) {
  const store = new FileSessionStore(root);
  await store.putSession(session);
  for (let i = 0; i < 4; i++) await store.appendSegment({ id: `g${i}`, sessionId: "ses_1", seq: i, channel: "mic", text: `t${i}`, startMs: i * 1_000, endMs: i * 1_000 + 900 });
  await store.putSpeakers({ sessionId: "ses_1", createdAt: 0, turns: [{ channel: "mic", startMs: 0, endMs: 1_900, speaker: 1 }], renames: [{ speaker: 1, name: "Ана", at: 0 }] });
  const clock = new ManualClock(50);
  const published: SummaryStatus[] = [];
  const service = new SummaryService({ root, store, profiles: new ProfileRegistry(builtInProfiles), clock, activeSessionId: () => undefined, isTranscribing: () => false, makeSummarizer, publish: (s) => published.push(SummaryStatus.parse(s)), warn: () => undefined, ...over });
  return { service, store, clock, published };
}
const start = { type: "summary.start", sessionId: "ses_1" };
const status = { type: "summary.status", sessionId: "ses_1" };

describe("SummaryService", () => {
  it("writes and stores a summary that knows the speakers' names", async () => {
    const s = new Scripted();
    const { service, store, published } = await setup(async () => s);
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "ready" } });
    expect(await service.handle(start)).toMatchObject({ ok: true, status: { state: "running" } });
    await service.idle();
    expect(s.who).toEqual(["Ана", "Ана", "Ана", "Room"]);
    expect((await store.get("ses_1"))!.summary).toMatchObject({ keynote: "K", model: "sonnet", createdAt: 50, chapters: [{ title: "One", lastSeq: 1 }, { title: "Two", firstSeq: 2 }] });
    expect(published.at(-1)).toMatchObject({ state: "done" });
  });

  it("summarizes the transcript as it reads with the corrections", async () => {
    const texts: string[] = [];
    const s = new Scripted();
    const outline = s.outline.bind(s);
    s.outline = async (request) => {
      texts.push(...request.lines.map((l) => l.text));
      return outline(request);
    };
    const { service, store } = await setup(async () => s);
    await store.putRepair({ sessionId: "ses_1", lines: [{ id: "g1", text: "поправен" }], model: "m", createdAt: 1 });
    await service.handle(start);
    await service.idle();
    expect(texts).toEqual(["t0", "поправен", "t2", "t3"]);
  });

  it("doesn't start while the transcript is made again", async () => {
    const { service } = await setup(async () => new Scripted(), { isTranscribing: (id) => id === "ses_1" });
    expect(await service.handle(start)).toMatchObject({ ok: false, code: "TRANSCRIPTION_BUSY" });
  });

  it("doesn't pay twice after a failure, but does start afresh when asked again", async () => {
    const failing = new Scripted("sonnet", (c) => {
      if (c === "whole") throw new NotetakerError("SUMMARY_FAILED");
    });
    const second = new Scripted();
    const third = new Scripted();
    const queue = [failing, second, third];
    const { service, clock } = await setup(async () => queue.shift());
    await service.handle(start);
    await service.idle();
    expect(await service.handle(status)).toMatchObject({ ok: true, status: { state: "ready", lastError: "SUMMARY_FAILED" } });
    await service.handle(start);
    await service.idle();
    expect(second.calls).toEqual(["whole"]);
    clock.advance(1);
    await service.handle(start);
    await service.idle();
    expect(third.calls).toEqual(["outline", "chapter 0", "chapter 1", "whole"]);
  });

  it("keeps the old summary when a new one is stopped", async () => {
    let quality: string | undefined;
    let stopNow: (() => void) | undefined;
    const { service, store } = await setup(async (q, signal) => {
      quality = q;
      return new Scripted("opus", () => (stopNow ? new Promise<void>((_, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted"))); stopNow!(); }) : undefined));
    });
    await store.putSummary({ sessionId: "ses_1", overview: "old", sections: [], createdAt: 1 });
    const reached = new Promise<void>((r) => (stopNow = r));
    await service.handle({ ...start, quality: "best" });
    await reached;
    expect(await service.handle(start)).toMatchObject({ ok: false, code: "SUMMARY_BUSY" });
    const stopped = await service.handle({ type: "summary.stop", sessionId: "ses_1" });
    expect(stopped).toMatchObject({ ok: true, status: { state: "done" } });
    expect(stopped.ok && stopped.status.lastError).toBeUndefined();
    expect(quality).toBe("best");
    expect((await store.get("ses_1"))!.summary!.overview).toBe("old");
  });

  it("refuses by code what it can't do", async () => {
    const { service } = await setup(async () => undefined);
    expect(await service.handle(start)).toMatchObject({ ok: false, code: "SUMMARY_UNAVAILABLE" });
    expect(await service.handle({ type: "summary.start" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await service.handle({ ...start, sessionId: "nope" })).toMatchObject({ ok: false, code: "SESSION_NOT_FOUND" });
    const live = await setup(async () => new Scripted(), { activeSessionId: () => "ses_1" });
    expect(await live.service.handle(start)).toMatchObject({ ok: false, code: "TRANSCRIPT_MISSING" });
    expect(await live.service.handle(status)).toMatchObject({ ok: true, status: { state: "none" } });
  });
});
