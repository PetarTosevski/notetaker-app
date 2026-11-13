import type { NoteSection } from "@notetaker/protocol";
import type { NotesRequest, Summarizer, SummaryDraft } from "./summarizer.js";

/**
 * Deterministic summarizer for tests and offline development: every new
 * segment becomes one item in the profile's first section, backed by that
 * segment. `failNext` makes the next call reject, to exercise retries.
 */
export class FakeSummarizer implements Summarizer {
  readonly id = "fake";
  readonly calls: { kind: "notes" | "summary"; request: NotesRequest }[] = [];
  private failures = 0;

  failNext(times = 1): void {
    this.failures += times;
  }

  async updateNotes(request: NotesRequest): Promise<NoteSection[]> {
    this.calls.push({ kind: "notes", request });
    this.maybeFail();
    return this.fold(request);
  }

  async summarize(request: NotesRequest): Promise<SummaryDraft> {
    this.calls.push({ kind: "summary", request });
    this.maybeFail();
    const sections = this.fold(request);
    const count = sections.reduce((n, s) => n + s.items.length, 0);
    return { overview: `${count} note(s).`, sections };
  }

  private maybeFail(): void {
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("fake summarizer failure");
    }
  }

  private fold({ profile, previous, segments }: NotesRequest): NoteSection[] {
    const first = profile.sections[0];
    if (!first) return [...previous];
    const added = segments.map((s) => ({ text: s.text, sourceSegmentIds: [s.id] }));
    const existing = previous.find((s) => s.key === first.key);
    const rest = previous.filter((s) => s.key !== first.key);
    return [{ key: first.key, title: first.title, items: [...(existing?.items ?? []), ...added] }, ...rest];
  }
}
