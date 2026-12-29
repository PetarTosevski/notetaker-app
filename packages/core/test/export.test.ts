import { describe, expect, it } from "vitest";
import { SessionExportFile, type SessionRecord } from "@notetaker/protocol";
import { exportFileName, formatDuration, toExportFile, toMarkdown } from "../src/index.js";

const record: SessionRecord = {
  session: {
    id: "ses_1",
    title: "The Hollow Lantern, session #7",
    profile: "ttrpg-session",
    status: "done",
    channels: ["mic", "system"],
    sttEngine: "whisper-local",
    sttModel: "large-v3-turbo-q5_0",
    languages: ["mk", "en"],
    createdAt: Date.UTC(2026, 10, 14, 21, 0),
    startedAt: Date.UTC(2026, 10, 14, 21, 10),
    endedAt: Date.UTC(2026, 10, 14, 23, 41),
  },
  segments: [
    { id: "seg_1", sessionId: "ses_1", seq: 0, channel: "mic", text: "She tells you the bell rang *last night*.", startMs: 6_394_000, endMs: 6_398_000 },
    { id: "seg_2", sessionId: "ses_1", seq: 1, channel: "system", text: "Да, кај мене е.", startMs: 6_415_000, endMs: 6_417_000 },
  ],
  summary: {
    sessionId: "ses_1",
    overview: "The party reached the Drowned Chapel.",
    sections: [
      { key: "threads", title: "Open plot threads", items: [{ text: "Who rang the bell?", sourceSegmentIds: ["seg_1"] }] },
      { key: "loot", title: "Loot and items", items: [] },
    ],
    createdAt: 0,
  },
};

describe("toMarkdown", () => {
  it("names the speaker where one was found", () => {
    const speakers = { sessionId: "ses_1", createdAt: 0, renames: [{ speaker: 2, name: "Ана", at: 1 }], turns: [{ channel: "mic" as const, startMs: 6_393_000, endMs: 6_399_000, speaker: 2 }] };
    const text = toMarkdown({ ...record, speakers });
    expect(text).toContain("**01:46:34 Ана:** She tells");
    expect(text).toContain("**01:46:55 Call:**");
  });

  it("writes the transcript as it reads with the corrections, and keeps both in the .json", () => {
    const first = record.segments[0]!;
    const repaired = { ...record, repair: { sessionId: record.session.id, lines: [{ id: first.id, text: "She tells you the bell rang last night." }], model: "m", createdAt: 1 } };
    const text = toMarkdown(repaired);
    expect(text).toContain("She tells you the bell rang last night.");
    expect(text).not.toContain(first.text.slice(0, 40).replace(/\*/g, "\\*"));
    expect(repaired.segments[0]!.text).toBe(first.text);
  });

  it("writes facts, the summary with source times, and the transcript", () => {
    expect(toMarkdown(record, { profileTitle: "TTRPG session" })).toBe(
      [
        "# The Hollow Lantern, session \\#7",
        "",
        "- Date: 2026-11-14",
        "- Length: 2 h 31 min",
        "- Profile: TTRPG session",
        "- Languages: mk, en",
        "- Audio: Room + Call",
        "- Speech: whisper-local (large-v3-turbo-q5_0)",
        "",
        "## Summary",
        "",
        "The party reached the Drowned Chapel.",
        "",
        "### Open plot threads",
        "",
        "- Who rang the bell? (01:46:34)",
        "",
        "## Transcript",
        "",
        "**01:46:34 Room:** She tells you the bell rang \\*last night\\*.",
        "",
        "**01:46:55 Call:** Да, кај мене е.",
        "",
      ].join("\n"),
    );
  });

  it("falls back to the latest notes, and says when nothing was transcribed", () => {
    const md = toMarkdown({
      session: record.session,
      segments: [],
      notes: { sessionId: "ses_1", version: 3, coversThroughSeq: 0, createdAt: 0, sections: [{ key: "a", title: "Decisions", items: [{ text: "Ship Thursday", sourceSegmentIds: [] }] }] },
    });
    expect(md).toContain("## Notes\n\n### Decisions\n\n- Ship Thursday\n");
    expect(md).toContain("_Nothing was transcribed._");
    expect(md).toContain("- Profile: ttrpg-session");
  });
});

describe("JSON export", () => {
  it("wraps the record in a versioned file that parses back", () => {
    const file = toExportFile(record, 123);
    expect(SessionExportFile.parse(JSON.parse(JSON.stringify(file)))).toEqual(file);
  });
});

describe("exportFileName", () => {
  it("slugs the title and adds the date and extension", () => {
    expect(exportFileName(record, "markdown")).toBe("the-hollow-lantern-session-7-2026-11-14.md");
    expect(exportFileName({ ...record, session: { ...record.session, title: "Чекај!" } }, "json")).toBe("чекај-2026-11-14.json");
    expect(exportFileName({ ...record, session: { ...record.session, title: "" } }, "json")).toBe("session-2026-11-14.json");
  });
});

describe("formatDuration", () => {
  it("reads naturally", () => {
    expect(formatDuration(45_000)).toBe("45 s");
    expect(formatDuration(39 * 60_000)).toBe("39 min");
    expect(formatDuration(151 * 60_000)).toBe("2 h 31 min");
  });
});
