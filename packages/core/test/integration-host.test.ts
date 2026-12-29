import { describe, expect, it } from "vitest";
import { NotetakerEvent, type Session } from "@notetaker/protocol";
import { backoffMs, InMemoryOutboxStore, IntegrationHost, ManualClock, type Integration, type OutboxStore } from "../src/index.js";
import { contractSession, describeIntegrationContract, describeOutboxStoreContract, FakeIntegration } from "../src/testing/index.js";

describeOutboxStoreContract("in-memory", { makeStore: () => new InMemoryOutboxStore() });
describeIntegrationContract("fake", {
  makeIntegration: async () => {
    const integration = new FakeIntegration();
    return { integration, effects: async () => integration.received.length };
  },
});

/** Shared with every integration id these tests use. */
const session: Session = contractSession("ses_1", 1_000, {
  shareWith: ["fake", "flaky", "revoked", "good", "bad", "picky", "summary-only", "dh", "removed"],
});
const base = { sessionId: "ses_1", at: 0 };
const seg = (seq: number) => ({ id: `seg_${seq}`, sessionId: "ses_1", seq, channel: "mic" as const, text: `Line ${seq}`, startMs: seq * 1000, endMs: seq * 1000 + 500 });

function setup(integrations: Integration[] = [new FakeIntegration()], outbox: OutboxStore = new InMemoryOutboxStore()) {
  const clock = new ManualClock(1_000);
  const errors: NotetakerEvent[] = [];
  const host = new IntegrationHost({
    integrations,
    outbox,
    clock,
    emit: (e) => errors.push(NotetakerEvent.parse(e)),
    maxBatch: 3,
    batchMs: 5_000,
    retry: { baseMs: 1_000, maxMs: 8_000, maxAttempts: 4 },
  });
  /** Feeds events and delivers. */
  const feed = async (...events: NotetakerEvent[]) => {
    for (const e of events) host.handle(e);
    await host.pump();
  };
  return { host, clock, errors, outbox, feed };
}

const lifecycle: NotetakerEvent[] = [
  { type: "session.started", ...base, session },
  ...[0, 1, 2, 3].map((n) => ({ type: "segment.final" as const, ...base, segment: seg(n) })),
  { type: "notes.updated", ...base, notes: { sessionId: "ses_1", version: 1, coversThroughSeq: 3, sections: [], createdAt: 5 } },
  { type: "session.ended", ...base, session: { ...session, status: "done", endedAt: 9_000 } },
  { type: "summary.ready", ...base, summary: { sessionId: "ses_1", overview: "Done.", sections: [], createdAt: 10 } },
];

describe("IntegrationHost.send", () => {
  const record = {
    session: { ...session, shareWith: [], status: "done" as const },
    segments: Array.from({ length: 230 }, (_, i) => seg(i)),
    speakers: { sessionId: "ses_1", createdAt: 0, turns: [{ channel: "mic" as const, startMs: 0, endMs: 400_000, speaker: 1 }], renames: [{ speaker: 1, name: "Ана", at: 0 }] },
    summary: { sessionId: "ses_1", overview: "Done.", sections: [], createdAt: 10 },
  };

  it("sends a repaired transcript as it reads with the corrections", async () => {
    const integration = new FakeIntegration();
    const { host } = setup([integration]);
    const first = record.segments[0]!;
    await host.send("fake", { ...record, repair: { sessionId: record.session.id, lines: [{ id: first.id, text: "Поправен прв ред." }], model: "m", createdAt: 1 } });
    await host.pump();
    await host.flushed();
    const lines = integration.received.flatMap((d) => (d.kind === "segments" ? d.segments : []));
    expect(lines[0]).toMatchObject({ id: first.id, seq: first.seq, text: "Поправен прв ред." });
    expect(lines.slice(1).map((l) => l.text)).toEqual(record.segments.slice(1).map((s) => s.text));
  });

  it("sends a finished session with speaker names, and again under new keys", async () => {
    const integration = new FakeIntegration();
    const { host, clock, errors } = setup([integration]);
    await host.send("fake", record);
    await host.pump();
    await host.flushed();
    expect(integration.received.map((d) => d.kind)).toEqual(["segments", "segments", "segments", "summary", "session.end"]);
    const lines = integration.received.flatMap((d) => (d.kind === "segments" ? d.segments : []));
    expect(lines.map((l) => l.seq)).toEqual(record.segments.map((s) => s.seq));
    expect(lines.every((l) => l.speaker === "Ана")).toBe(true);
    clock.advance(1);
    await host.send("fake", record);
    await host.pump();
    await host.flushed();
    // One version per sending, higher the second time: the receiver replaces the lines.
    const versions = integration.received.flatMap((d) => (d.kind === "segments" ? [d.transcriptVersion] : []));
    expect(new Set(versions.slice(0, 3)).size).toBe(1);
    expect(new Set(versions.slice(3)).size).toBe(1);
    expect(versions[3]).toBeGreaterThan(versions[0]!);
    const keys = integration.received.map((d) => d.idempotencyKey);
    expect(new Set(keys).size).toBe(10);
    // dualityheart takes keys of at most 96 characters; ids are 40 long.
    expect(Math.max(...keys.map((k) => k.length)) - "ses_1".length + 40).toBeLessThanOrEqual(96);
    expect(errors).toEqual([]);
  });

  it("refuses an app that isn't there or isn't connected", async () => {
    await expect(setup().host.send("nope", record)).rejects.toMatchObject({ code: "INTEGRATION_UNKNOWN" });
  });
});

describe("IntegrationHost", () => {
  it("delivers a session in order, batching segments, with stable idempotency keys", async () => {
    const fake = new FakeIntegration();
    const { feed, outbox } = setup([fake]);
    await feed(...lifecycle);
    expect(fake.received.map((d) => d.idempotencyKey)).toEqual([
      "ses_1:start",
      "ses_1:segments:0-2", // a full batch of 3
      "ses_1:segments:3-3", // flushed before the notes
      "ses_1:notes:1",
      "ses_1:end",
      "ses_1:summary",
    ]);
    expect(await outbox.pendingCounts()).toEqual({});
  });

  it("sends a partial batch once it has waited batchMs", async () => {
    const fake = new FakeIntegration();
    const { feed, clock, host } = setup([fake]);
    await feed(lifecycle[0]!, lifecycle[1]!);
    expect(fake.received.map((d) => d.kind)).toEqual(["session.start"]);
    clock.advance(5_000);
    await host.pump();
    expect(fake.received.map((d) => d.kind)).toEqual(["session.start", "segments"]);
  });

  it("retries with backoff, holding later rows back so order is kept", async () => {
    const fake = new FakeIntegration();
    const { feed, clock, host, errors } = setup([fake]);
    fake.failNext(2);
    await feed(...lifecycle);
    expect(fake.received).toEqual([]);
    expect(errors).toMatchObject([{ code: "INTEGRATION_FAILED", fatal: false, sessionId: "ses_1" }]); // first failure only

    clock.advance(999);
    await host.pump();
    expect(fake.calls).toHaveLength(1); // not due yet: 1 s after the first failure
    clock.advance(1);
    await host.pump(); // second failure: next try in 2 s
    clock.advance(2_000);
    await host.pump();
    expect(fake.received.map((d) => d.idempotencyKey)).toEqual([
      "ses_1:start", "ses_1:segments:0-2", "ses_1:segments:3-3", "ses_1:notes:1", "ses_1:end", "ses_1:summary",
    ]);
    expect(errors).toHaveLength(1);
  });

  it("gives up after maxAttempts or on INTEGRATION_REJECTED, then moves on", async () => {
    const flaky = new FakeIntegration("flaky");
    const { feed, clock, host, errors, outbox } = setup([flaky]);
    flaky.failNext(4);
    await feed(lifecycle[0]!);
    for (const wait of [1_000, 2_000, 4_000]) {
      clock.advance(wait);
      await host.pump();
    }
    expect(flaky.calls).toHaveLength(4);
    expect(errors.map((e) => e.type === "error" && e.code)).toEqual(["INTEGRATION_FAILED", "INTEGRATION_FAILED"]); // first + final
    await feed(lifecycle[1]!, lifecycle[2]!, lifecycle[3]!); // a full batch: delivered, not blocked by the dead row
    expect(flaky.received.map((d) => d.kind)).toEqual(["segments"]);

    const revoked = new FakeIntegration("revoked");
    revoked.rejectAll();
    const second = setup([revoked]);
    await second.feed(lifecycle[0]!);
    expect(revoked.calls).toHaveLength(1);
    expect(second.errors).toMatchObject([{ code: "INTEGRATION_REJECTED" }]);
    expect(await second.outbox.pendingCounts()).toEqual({});
    expect(await outbox.pendingCounts()).toEqual({});
  });

  it("isolates integrations: one failing doesn't delay another", async () => {
    const good = new FakeIntegration("good");
    const bad = new FakeIntegration("bad");
    bad.failNext(100);
    const { feed } = setup([good, bad]);
    await feed(...lifecycle);
    expect(good.received).toHaveLength(6);
    expect(bad.received).toHaveLength(0);
  });

  it("sends nothing for sessions no integration accepts, and only implemented hooks", async () => {
    const picky = new FakeIntegration("picky", (s) => s.workspaceId === "campaign-7");
    const summaryOnly: Integration & { got: string[] } = {
      id: "summary-only",
      got: [],
      accepts: () => true,
      onSummary: async (d) => void summaryOnly.got.push(d.idempotencyKey),
    };
    const { feed, outbox } = setup([picky, summaryOnly]);
    await feed(...lifecycle);
    expect(picky.calls).toEqual([]);
    expect(summaryOnly.got).toEqual(["ses_1:summary"]);
    expect(await outbox.pendingCounts()).toEqual({});
  });

  it("keeps a session private unless it was shared with the integration", async () => {
    const shared = new FakeIntegration("shared");
    const other = new FakeIntegration("other");
    const { feed } = setup([shared, other]);
    const only = (s: Session) => ({ ...s, shareWith: ["shared"] });
    await feed(...lifecycle.map((e) => ("session" in e && e.type === "session.started" ? { ...e, session: only(e.session) } : e)));
    expect(shared.received.length).toBeGreaterThan(0);
    expect(other.calls).toEqual([]);

    const nobody = setup([new FakeIntegration("fake")]);
    const priv = contractSession("ses_1", 1_000);
    await nobody.feed({ type: "session.started", ...base, session: priv }, ...lifecycle.slice(1));
    expect(await nobody.outbox.pendingCounts()).toEqual({});
  });

  it("lists installed integrations by id and title", () => {
    const titled: Integration = { id: "dualityheart", title: "Dualityheart", accepts: () => true };
    expect(setup([titled, new FakeIntegration("bare")]).host.list()).toEqual([
      { id: "dualityheart", title: "Dualityheart" },
      { id: "bare", title: "bare" },
    ]);
  });

  it("lists undelivered rows and sends a failed one again with the same key", async () => {
    const revoked = new FakeIntegration("revoked");
    revoked.rejectAll();
    const { feed, host, outbox } = setup([revoked]);
    await feed(lifecycle[0]!);
    const [dead] = await host.deliveries();
    expect(dead).toMatchObject({ integrationId: "revoked", sessionTitle: "Session ses_1", kind: "session.start", status: "failed" });

    const fixed = new FakeIntegration("revoked");
    const again = setup([fixed], outbox);
    await again.host.retryDead(dead!.id);
    await again.host.flushed();
    await again.host.pump();
    expect(fixed.received.map((d) => d.idempotencyKey)).toEqual(["ses_1:start"]);
    expect(await again.host.deliveries()).toEqual([]);
    await expect(again.host.retryDead(dead!.id)).rejects.toMatchObject({ code: "DELIVERY_NOT_FOUND" });
  });

  it("delivers rows left from a previous run after a restart", async () => {
    const outbox = new InMemoryOutboxStore();
    const before = new FakeIntegration("dh");
    before.failNext(100);
    const first = setup([before], outbox);
    await first.feed(...lifecycle);
    expect(await outbox.pendingCounts()).toEqual({ dh: 6 });

    const after = new FakeIntegration("dh");
    const second = setup([after], outbox);
    second.clock.advance(60_000);
    await second.host.pump();
    expect(after.received).toHaveLength(6);
  });

  it("marks rows for an integration that is no longer installed as dead", async () => {
    const outbox = new InMemoryOutboxStore();
    const old = new FakeIntegration("removed");
    old.failNext(1);
    await setup([old], outbox).feed(lifecycle[0]!);
    const { host, clock } = setup([], outbox);
    clock.advance(10_000);
    await host.pump();
    expect(await outbox.pendingCounts()).toEqual({});
  });

  it("reports an outbox failure without throwing", async () => {
    const broken: OutboxStore = {
      ...new InMemoryOutboxStore(),
      add: () => Promise.reject(new Error("disk full")),
      heads: () => Promise.reject(new Error("disk gone")),
      remove: async () => undefined,
      update: async () => undefined,
      pruneDead: async () => 0,
      pendingCounts: async () => ({}),
      list: async () => [],
      revive: async () => false,
    };
    const { feed, errors } = setup([new FakeIntegration()], broken);
    await feed(lifecycle[0]!);
    expect(errors.map((e) => e.type === "error" && e.message)).toEqual(["disk full", "disk gone"]);
  });

  it("refuses duplicate integration ids", () => {
    expect(() => setup([new FakeIntegration("x"), new FakeIntegration("x")])).toThrow(/unique/);
  });
});

describe("backoffMs", () => {
  it("doubles from the base and caps", () => {
    const p = { baseMs: 1_000, maxMs: 5_000, maxAttempts: 9 };
    expect([1, 2, 3, 4, 5].map((n) => backoffMs(n, p))).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
    expect(backoffMs(1)).toBe(5_000);
  });
});
