import type { NoteSection, TranscriptSegment } from "@notetaker/protocol";
import { NotetakerError } from "./errors.js";

/** One section a profile asks for, e.g. "decisions" or "npcs". */
export interface ProfileSection {
  key: string;
  title: string;
  /** What belongs in the section, written for the model. */
  description: string;
}

/**
 * A summary profile: what kind of session this is and which note sections
 * it keeps. Profiles are data registered with a ProfileRegistry (rule A5);
 * core never branches on a profile id.
 */
export interface SummaryProfile {
  id: string;
  title: string;
  /** Who is talking and what matters, written for the model. */
  instructions: string;
  sections: readonly ProfileSection[];
  /** What the final overview should cover. */
  overviewHint: string;
}

/**
 * One incremental pass: the notes so far plus only the transcript that
 * arrived since (ARCHITECTURE.md: cost and latency stay flat over a long
 * session).
 */
export interface NotesRequest {
  profile: SummaryProfile;
  previous: readonly NoteSection[];
  /** Final segments not yet covered by `previous`, in seq order. */
  segments: readonly TranscriptSegment[];
}

export interface SummaryDraft {
  overview: string;
  sections: NoteSection[];
}

/** A notes/summary backend (Claude, a fake, ...). Implementations pass
 *  `describeSummarizerContract`. Failures reject; the caller retries. */
export interface Summarizer {
  readonly id: string;
  /** The full, updated notes (a replacement for `previous`). */
  updateNotes(request: NotesRequest): Promise<NoteSection[]>;
  /** The final summary: updated notes plus a prose overview. */
  summarize(request: NotesRequest): Promise<SummaryDraft>;
}

/** Profiles by id. The composition root registers the built-in ones and
 *  any an integration brings. */
export class ProfileRegistry {
  private readonly profiles = new Map<string, SummaryProfile>();

  constructor(profiles: readonly SummaryProfile[] = []) {
    for (const p of profiles) this.register(p);
  }

  register(profile: SummaryProfile): void {
    if (this.profiles.has(profile.id)) throw new Error(`profile "${profile.id}" is already registered`);
    this.profiles.set(profile.id, profile);
  }

  has(id: string): boolean {
    return this.profiles.has(id);
  }

  get(id: string): SummaryProfile {
    const profile = this.profiles.get(id);
    if (!profile) throw new NotetakerError("SUMMARY_PROFILE_UNKNOWN");
    return profile;
  }

  ids(): string[] {
    return [...this.profiles.keys()];
  }
}

/**
 * Makes a summarizer's sections safe to publish: only the profile's
 * sections, in profile order, with the profile's titles; empty items
 * dropped; source ids limited to segments that exist. Every section is
 * present (possibly empty), so consumers can render a stable layout.
 */
export function normalizeSections(
  profile: SummaryProfile,
  sections: readonly NoteSection[],
  knownSegmentIds: ReadonlySet<string>,
): NoteSection[] {
  const byKey = new Map<string, NoteSection>();
  for (const s of sections) {
    const existing = byKey.get(s.key);
    byKey.set(s.key, existing ? { ...existing, items: [...existing.items, ...s.items] } : s);
  }
  return profile.sections.map((ps) => ({
    key: ps.key,
    title: ps.title,
    items: (byKey.get(ps.key)?.items ?? [])
      .map((item) => ({
        text: item.text.trim(),
        sourceSegmentIds: [...new Set(item.sourceSegmentIds)].filter((id) => knownSegmentIds.has(id)),
      }))
      .filter((item) => item.text !== ""),
  }));
}
