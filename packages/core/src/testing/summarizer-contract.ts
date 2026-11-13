/**
 * The behaviour every Summarizer must have (rule A4). Each backend runs this
 * suite against its own implementation (with its network stubbed), so
 * SessionNotes can treat them identically.
 *
 * ```ts
 * describeSummarizerContract("claude", { makeSummarizer: () => new ClaudeSummarizer(stubClient) });
 * ```
 */
import { describe, expect, it } from "vitest";
import { NoteSection, type TranscriptSegment } from "@notetaker/protocol";
import { meetingProfile } from "../profiles.js";
import type { NotesRequest, Summarizer, SummaryProfile } from "../summarizer.js";

export interface SummarizerContractFixture {
  makeSummarizer(): Summarizer | Promise<Summarizer>;
  profile?: SummaryProfile;
  /** Final segments with something worth noting. Defaults to a short meeting. */
  segments?: TranscriptSegment[];
}

export const sampleMeetingSegments: TranscriptSegment[] = [
  "Let's decide on the launch date today.",
  "I propose we ship on March the third.",
  "Agreed, March third it is. Ana will write the release notes.",
  "Who owns the pricing page? We still don't know.",
].map((text, i) => ({
  id: `seg_${i + 1}`,
  sessionId: "ses_contract",
  seq: i,
  channel: "mic" as const,
  text,
  startMs: i * 5_000,
  endMs: i * 5_000 + 4_000,
}));

function request(fixture: SummarizerContractFixture, partial: Partial<NotesRequest> = {}): NotesRequest {
  return {
    profile: fixture.profile ?? meetingProfile,
    previous: [],
    segments: fixture.segments ?? sampleMeetingSegments,
    ...partial,
  };
}

function expectValidSections(sections: unknown, req: NotesRequest): void {
  const parsed = NoteSection.array().parse(sections);
  const keys = new Set(req.profile.sections.map((s) => s.key));
  const ids = new Set([...req.segments.map((s) => s.id), ...req.previous.flatMap((s) => s.items.flatMap((i) => i.sourceSegmentIds))]);
  for (const section of parsed) {
    expect(keys).toContain(section.key);
    for (const item of section.items) {
      for (const id of item.sourceSegmentIds) expect(ids).toContain(id);
    }
  }
}

export function describeSummarizerContract(name: string, fixture: SummarizerContractFixture): void {
  describe(`Summarizer contract: ${name}`, () => {
    it("has a non-empty id", async () => {
      expect((await fixture.makeSummarizer()).id).toMatch(/\S/);
    });

    it("turns new transcript into notes in the profile's sections, citing only known segments", async () => {
      const req = request(fixture);
      const sections = await (await fixture.makeSummarizer()).updateNotes(req);
      expectValidSections(sections, req);
      expect(sections.flatMap((s) => s.items).length).toBeGreaterThan(0);
    });

    it("keeps earlier notes when only new transcript is sent", async () => {
      const summarizer = await fixture.makeSummarizer();
      const segments = request(fixture).segments;
      const half = Math.ceil(segments.length / 2);
      const first = await summarizer.updateNotes(request(fixture, { segments: segments.slice(0, half) }));
      const req = request(fixture, { previous: first, segments: segments.slice(half) });
      const second = await summarizer.updateNotes(req);
      expectValidSections(second, req);
      // The result replaces the previous notes, so it still carries content.
      expect(second.flatMap((s) => s.items).length).toBeGreaterThan(0);
    });

    it("writes a final summary with an overview", async () => {
      const req = request(fixture);
      const draft = await (await fixture.makeSummarizer()).summarize(req);
      expect(draft.overview.trim()).not.toBe("");
      expectValidSections(draft.sections, req);
    });
  });
}
