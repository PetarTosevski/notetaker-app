import { describe, expect, it } from "vitest";
import { SentEntry, type SessionRecord } from "@notetaker/protocol";
import { changedSince, InMemoryOutboxStore, IntegrationHost, latestSent, ManualClock, sentSnapshot, type SentLog } from "../src/index.js";
import { contractSession, FakeIntegration } from "../src/testing/index.js";

const seg = (seq: number) => ({ id: `seg_${seq}`, sessionId: "ses_1", seq, channel: "mic" as const, text: `Line ${seq}`, startMs: seq * 1000, endMs: seq * 1000 + 500 });
const record: SessionRecord = {
  session: { ...contractSession("ses_1", 1_000), title: "Session 12", status: "done" },
  segments: [0, 1, 2].map(seg),
  speakers: {
    sessionId: "ses_1",
    createdAt: 0,
    turns: [{ channel: "mic", startMs: 0, endMs: 9_000, speaker: 1 }],
    renames: [
      { speaker: 2, name: "Бојан", at: 0 },
      { speaker: 1, name: "Ана", at: 1 },
    ],
  },
  summary: { sessionId: "ses_1", overview: "Done.", sections: [], createdAt: 10 },
};

function setup(integration = new FakeIntegration()) {
  const clock = new ManualClock(5_000);
  const queued: { sessionId: string; entry: SentEntry }[] = [];
  const delivered: { sessionId: string; integrationId: string; key: string; at: number }[] = [];
  const errors: string[] = [];
  const sent: SentLog = {
    queued: async (sessionId, entry) => void queued.push({ sessionId, entry: SentEntry.parse(entry) }),
    delivered: async (sessionId, integrationId, key, at) => void delivered.push({ sessionId, integrationId, key, at }),
  };
  const host = new IntegrationHost({ integrations: [integration], outbox: new InMemoryOutboxStore(), clock, emit: (e) => void (e.type === "error" && errors.push(e.code)), sent });
  return { host, clock, queued, delivered, errors, integration, sent };
}

describe("what was sent of a session", () => {
  it("is the session as the app gets it: title, names by speaker, which transcript and summary", () => {
    expect(sentSnapshot(record, "fake", 7, "k")).toEqual({
      integrationId: "fake",
      sentAt: 7,
      lastKey: "k",
      title: "Session 12",
      names: [
        { speaker: 1, name: "Ана" },
        { speaker: 2, name: "Бојан" },
      ],
      revision: 1,
      summaryAt: 10,
      lines: 3,
    });
    expect(sentSnapshot({ session: record.session, segments: [], revision: 3 }, "fake", 7, "k")).toEqual({ integrationId: "fake", sentAt: 7, lastKey: "k", title: "Session 12", names: [], revision: 3, lines: 0 });
  });

  it("says what reads differently since, and nothing when it is the same", () => {
    const sent = sentSnapshot(record, "fake", 7, "k");
    expect(changedSince(record, sent)).toEqual([]);
    expect(changedSince({ ...record, session: { ...record.session, title: "The heist" } }, sent)).toEqual(["title"]);
    const renamed = { ...record.speakers!, renames: [...record.speakers!.renames, { speaker: 1, name: "Ана М.", at: 9 }] };
    expect(changedSince({ ...record, speakers: renamed }, sent)).toEqual(["names"]);
    // A name given and taken back reads the same as before.
    const undone = { ...record.speakers!, renames: [...record.speakers!.renames, { speaker: 3, name: "Вера", at: 9 }, { speaker: 3, name: "", at: 10 }] };
    expect(changedSince({ ...record, speakers: undone }, sent)).toEqual([]);
    expect(changedSince({ ...record, revision: 2, summary: { ...record.summary!, createdAt: 99 }, session: { ...record.session, title: "X" } }, sent)).toEqual(["title", "transcript", "summary"]);
    expect(changedSince({ ...record, summary: undefined }, sent)).toEqual(["summary"]);
  });

  it("keeps the newest sending per app", () => {
    const a = sentSnapshot(record, "a", 1, "k1");
    const b = sentSnapshot(record, "b", 2, "k2");
    const again = sentSnapshot(record, "a", 3, "k3");
    expect(latestSent([a, b, again])).toEqual([again, b]);
    expect(latestSent([])).toEqual([]);
  });
});

describe("IntegrationHost, noting what was sent", () => {
  it("notes a sending once it is queued, and that it arrived with its last delivery", async () => {
    const { host, queued, delivered, integration } = setup();
    await host.send("fake", record);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ sessionId: "ses_1", entry: { integrationId: "fake", sentAt: 5_000, title: "Session 12", lines: 3, lastKey: "ses_1:5000:end" } });
    await host.pump();
    await host.flushed();
    expect(integration.received.map((d) => d.kind)).toEqual(["segments", "summary", "session.end"]);
    // Every delivery is reported; the log picks the one that ends a sending.
    expect(delivered.map((d) => d.key)).toEqual(integration.received.map((d) => d.idempotencyKey));
    expect(delivered.at(-1)).toEqual({ sessionId: "ses_1", integrationId: "fake", key: queued[0]!.entry.lastKey, at: 5_000 });
  });

  it("does not note as arrived what did not arrive", async () => {
    const { host, delivered, integration } = setup();
    integration.rejectAll();
    await host.send("fake", record);
    await host.pump();
    await host.flushed();
    expect(delivered).toEqual([]);
  });

  it("still sends when the note can't be written, and says so", async () => {
    const made = setup();
    made.sent.queued = async () => Promise.reject(new Error("disk full"));
    await made.host.send("fake", record);
    await made.host.pump();
    await made.host.flushed();
    expect(made.integration.received).toHaveLength(3);
    expect(made.errors).toEqual(["INTEGRATION_FAILED"]);
  });

  it("notes nothing for an app it does not know", async () => {
    const { host, queued } = setup();
    await expect(host.send("nope", record)).rejects.toMatchObject({ code: "INTEGRATION_UNKNOWN" });
    expect(queued).toEqual([]);
  });
});
