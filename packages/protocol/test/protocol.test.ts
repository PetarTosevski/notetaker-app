import { describe, expect, it } from "vitest";
import { AudioChunk, NotesUpdate, NotetakerCommand, NotetakerEvent, PushAck, PushRequest, TranscriptSegment } from "../src/index.js";

const segment = {
  id: "seg_1",
  sessionId: "ses_1",
  seq: 0,
  channel: "mic",
  text: "Hello",
  startMs: 0,
  endMs: 400,
} as const;

describe("protocol schemas", () => {
  it("accepts a valid segment and rejects one that ends before it starts", () => {
    expect(TranscriptSegment.safeParse(segment).success).toBe(true);
    const bad = TranscriptSegment.safeParse({ ...segment, endMs: -1 });
    expect(bad.success).toBe(false);
    const backwards = TranscriptSegment.safeParse({ ...segment, startMs: 500 });
    expect(backwards.error?.issues[0]?.path).toEqual(["endMs"]);
  });

  it("accepts language codes and rejects junk", () => {
    expect(TranscriptSegment.safeParse({ ...segment, language: "mk" }).success).toBe(true);
    expect(TranscriptSegment.safeParse({ ...segment, language: "Macedonian" }).success).toBe(false);
  });

  it("rejects unknown channels", () => {
    expect(TranscriptSegment.safeParse({ ...segment, channel: "bluetooth" }).success).toBe(false);
  });

  it("discriminates events by type", () => {
    const e = NotetakerEvent.parse({ type: "segment.final", sessionId: "ses_1", at: 1, segment });
    expect(e.type === "segment.final" && e.segment.text).toBe("Hello");
    expect(NotetakerEvent.safeParse({ type: "segment.final", sessionId: "ses_1", at: 1 }).success).toBe(false);
    expect(NotetakerEvent.safeParse({ type: "nope", sessionId: "ses_1", at: 1 }).success).toBe(false);
  });

  it("defaults note item sources to an empty list", () => {
    const n = NotesUpdate.parse({
      sessionId: "ses_1",
      version: 1,
      coversThroughSeq: 0,
      createdAt: 1,
      sections: [{ key: "npcs", title: "NPCs", items: [{ text: "Mira the smith" }] }],
    });
    expect(n.sections[0]?.items[0]?.sourceSegmentIds).toEqual([]);
  });

  it("fills command defaults so callers can send the minimum", () => {
    expect(NotetakerCommand.parse({ type: "session.start" })).toEqual({
      type: "session.start",
      title: "Untitled session",
      profile: "meeting",
      channels: ["mic"],
      languages: [],
      liveTranscript: true,
      shareWith: [],
    });
  });

  it("accepts audio chunks of bounded size and rejects other payloads", () => {
    const ok = { channel: "mic", sampleRate: 16_000, samples: new Int16Array(1600) };
    expect(AudioChunk.safeParse(ok).success).toBe(true);
    expect(AudioChunk.safeParse({ ...ok, samples: new Int16Array(0) }).success).toBe(false);
    expect(AudioChunk.safeParse({ ...ok, samples: new Int16Array(48_001) }).success).toBe(false);
    expect(AudioChunk.safeParse({ ...ok, samples: [1, 2, 3] }).success).toBe(false);
    expect(AudioChunk.safeParse({ ...ok, channel: "speaker" }).success).toBe(false);
    expect(AudioChunk.safeParse({ ...ok, sampleRate: 1_000_000 }).success).toBe(false);
  });
});

describe("settings schemas", () => {
  it("accepts a well-formed Claude key (trimmed) and rejects anything else", async () => {
    const { ClaudeApiKey, SettingsCommand } = await import("../src/index.js");
    const key = `sk-ant-api03-${"a".repeat(40)}`;
    expect(ClaudeApiKey.parse(`  ${key} `)).toBe(key);
    expect(ClaudeApiKey.safeParse("sk-proj-123").success).toBe(false);
    expect(ClaudeApiKey.safeParse(`${key} rm -rf`).success).toBe(false);
    expect(SettingsCommand.safeParse({ type: "settings.setClaudeKey", key }).success).toBe(true);
    expect(SettingsCommand.safeParse({ type: "settings.dump" }).success).toBe(false);
  });

  it("parses a summary.retry command", () => {
    expect(NotetakerCommand.parse({ type: "summary.retry", sessionId: "ses_1" })).toEqual({ type: "summary.retry", sessionId: "ses_1" });
  });
});

describe("HTTP push v1", () => {
  it("defaults duplicate to false and requires ok: true", () => {
    expect(PushAck.parse({ ok: true })).toEqual({ ok: true, duplicate: false });
    expect(PushAck.safeParse({ ok: false }).success).toBe(false);
  });

  it("only takes schemaVersion 1 requests", () => {
    const delivery = { kind: "session.end", idempotencyKey: "s:end", session: { id: "s", title: "", profile: "meeting", status: "done", channels: ["mic"], sttEngine: "fake", createdAt: 1 } };
    expect(PushRequest.safeParse({ schemaVersion: 1, delivery }).success).toBe(true);
    expect(PushRequest.safeParse({ schemaVersion: 2, delivery }).success).toBe(false);
  });
});
