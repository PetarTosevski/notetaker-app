import { describe, expect, it } from "vitest";
import { NotesUpdate, NotetakerCommand, NotetakerEvent, TranscriptSegment } from "../src/index.js";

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
    });
  });
});
