/** The behaviour every RecordingSummarizer must have (rule A4). */
import { describe, expect, it } from "vitest";
import { NoteItem, NoteSection } from "@notetaker/protocol";
import { meetingProfile, ttrpgSessionProfile } from "../profiles.js";
import type { RecordingSummarizer, SpokenLine } from "../recording-summary.js";

export const sampleLines: SpokenLine[] = ["Да почнеме со буџетот.", "Се согласуваме на 500 евра.", "Сега за патувањето.", "Ана ќе ги купи картите."].map((text, i) => ({
  id: `seg_${i}`,
  seq: i,
  startMs: i * 60_000,
  endMs: i * 60_000 + 5_000,
  who: i % 2 === 0 ? "Петар" : "Speaker 2",
  text,
}));

export function describeRecordingSummarizerContract(name: string, make: () => RecordingSummarizer): void {
  describe(`RecordingSummarizer contract: ${name}`, () => {
    it("names its model", () => expect(make().model).toMatch(/\S/));

    for (const profile of [meetingProfile, ttrpgSessionProfile]) {
      it(`writes all three levels for ${profile.id}, citing the lines it was given`, async () => {
        const s = make();
        const outline = await s.outline({ profile, lines: sampleLines });
        expect(outline.length).toBeGreaterThan(0);
        for (const c of outline) expect(sampleLines.map((l) => l.id)).toContain(c.firstId);

        const lines = sampleLines.slice(2);
        const chapter = await s.chapter({ profile, titles: ["A", "B"], index: 1, lines });
        expect(chapter.brief).toMatch(/\S/);
        const check = (items: NoteItem[], ids: string[]) => {
          for (const i of NoteItem.array().parse(items)) for (const id of i.sourceSegmentIds) expect(ids).toContain(id);
        };
        check(chapter.details, lines.map((l) => l.id));
        check(NoteSection.array().parse(chapter.sections).flatMap((x) => x.items), lines.map((l) => l.id));

        const whole = await s.whole({ profile, chapters: [{ ...chapter, title: "B" }] });
        expect(whole.keynote).toMatch(/\S/);
        expect(whole.overview).toMatch(/\S/);
        expect(profile.sections.map((x) => x.key)).toEqual(expect.arrayContaining(whole.sections.map((x) => x.key)));
        check(whole.sections.flatMap((x) => x.items), lines.map((l) => l.id));
      });
    }
  });
}
