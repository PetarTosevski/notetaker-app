import type { NameSuggestion, NoteItem, NoteSection, Summary, SummaryLogStep, TranscriptSegment } from "@notetaker/protocol";
import type { Clock } from "./ports.js";
import { normalizeSections, type SummaryProfile } from "./summarizer.js";

/** A transcript line as a model sees it. */
export interface SpokenLine {
  id: string;
  seq: number;
  startMs: number;
  endMs: number;
  /** A name, "Speaker 2", or the channel when nobody was found. */
  who: string;
  text: string;
}

export interface ChapterNotes {
  brief: string;
  details: NoteItem[];
  /** The profile's sections, from this chapter only. */
  sections: NoteSection[];
}

export interface WholeNotes {
  keynote: string;
  overview: string;
  /** The profile's sections for the whole session, duplicates merged. */
  sections: NoteSection[];
}

/** Port: writes the three levels of a summary. Failures reject. */
export interface RecordingSummarizer {
  readonly model: string;
  /** Where each chapter starts: the id of its first line. */
  outline(request: { profile: SummaryProfile; lines: readonly SpokenLine[] }): Promise<{ title: string; firstId: string }[]>;
  chapter(request: { profile: SummaryProfile; titles: readonly string[]; index: number; lines: readonly SpokenLine[] }): Promise<ChapterNotes>;
  whole(request: { profile: SummaryProfile; chapters: readonly (ChapterNotes & { title: string })[] }): Promise<WholeNotes>;
}

/** Port: finds out who the speakers are, from what is said. */
export interface SpeakerNamer {
  suggest(request: { lines: readonly SpokenLine[]; speakers: readonly number[]; expectedNames: readonly string[] }): Promise<NameSuggestion[]>;
}

/** Port: finished steps survive a failure. */
export interface SummaryLog {
  load(): Promise<SummaryLogStep[]>;
  append(step: SummaryLogStep): Promise<void>;
}

export function spokenLines(segments: readonly TranscriptSegment[], labels: readonly (string | undefined)[]): SpokenLine[] {
  return segments.map((s, i) => ({ id: s.id, seq: s.seq, startMs: s.startMs, endMs: s.endMs, who: labels[i] ?? (s.channel === "system" ? "Call" : "Room"), text: s.text }));
}

export interface SummarizeRecordingOptions {
  sessionId: string;
  lines: readonly SpokenLine[];
  profile: SummaryProfile;
  summarizer: RecordingSummarizer;
  log: SummaryLog;
  clock: Clock;
  /** Awaited before each request: throw to stop. */
  beforeStep?: () => Promise<void>;
  onProgress?: (fraction: number) => void;
}

/** Chapters are written side by side, this many at a time. */
const PARALLEL = 3;

/**
 * One pass over a finished transcript: split it into chapters, summarize
 * each from its own lines, then the whole from the chapters. Only the first
 * step reads the full transcript, so the cost stays close to reading it
 * twice. Whatever the model returns, chapters cover every line exactly once
 * and citations point at lines that exist.
 */
export async function summarizeRecording(o: SummarizeRecordingOptions): Promise<Summary> {
  if (o.lines.length === 0) throw new Error("nothing to summarize");
  const { profile, lines } = o;
  const steps = await o.log.load();

  let outline = steps.find((s) => s.step === "outline")?.chapters;
  if (!outline) {
    await o.beforeStep?.();
    outline = chapterStarts(await o.summarizer.outline({ profile, lines }), lines);
    await o.log.append({ step: "outline", chapters: outline });
  }
  const chapters = outline.map((c, i) => {
    const next = outline[i + 1]?.firstSeq ?? Infinity;
    return { title: c.title, lines: lines.filter((l) => l.seq >= c.firstSeq && l.seq < next) };
  });
  const titles = chapters.map((c) => c.title);
  const total = chapters.length + 2;
  let finished = 1;
  o.onProgress?.(finished / total);

  const notes: ChapterNotes[] = [];
  const todo: number[] = [];
  for (const i of chapters.keys()) {
    const done = steps.find((s) => s.step === "chapter" && s.index === i);
    if (done?.step === "chapter") {
      notes[i] = done;
      finished++;
    } else todo.push(i);
  }
  let failed = false;
  const work = async () => {
    for (let i = todo.shift(); i !== undefined && !failed; i = todo.shift()) {
      const chapter = chapters[i]!;
      try {
        await o.beforeStep?.();
        const raw = await o.summarizer.chapter({ profile, titles, index: i, lines: chapter.lines });
        const known = new Set(chapter.lines.map((l) => l.id));
        const clean = { brief: raw.brief.trim(), details: cited(raw.details, known), sections: normalizeSections(profile, raw.sections, known) };
        await o.log.append({ step: "chapter", index: i, ...clean });
        notes[i] = clean;
        o.onProgress?.(++finished / total);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  // allSettled: chapters under way are finished and kept when one fails.
  const results = await Promise.allSettled(Array.from({ length: PARALLEL }, work));
  for (const r of results) if (r.status === "rejected") throw r.reason;

  await o.beforeStep?.();
  const whole = await o.summarizer.whole({ profile, chapters: notes.map((n, i) => ({ ...n, title: titles[i]! })) });
  o.onProgress?.(1);
  return {
    sessionId: o.sessionId,
    keynote: whole.keynote.trim(),
    overview: whole.overview.trim(),
    sections: normalizeSections(profile, whole.sections, new Set(lines.map((l) => l.id))),
    chapters: chapters.map((c, i) => ({
      title: c.title,
      firstSeq: c.lines[0]!.seq,
      lastSeq: c.lines.at(-1)!.seq,
      startMs: c.lines[0]!.startMs,
      endMs: Math.max(...c.lines.map((l) => l.endMs)),
      brief: notes[i]!.brief,
      details: notes[i]!.details,
    })),
    model: o.summarizer.model,
    createdAt: o.clock.now(),
  };
}

/** Usable chapter starts from whatever was proposed: known lines, in order,
 *  each once, the first at the beginning. */
export function chapterStarts(proposed: readonly { title: string; firstId: string }[], lines: readonly SpokenLine[]): { title: string; firstSeq: number }[] {
  const seqOf = new Map(lines.map((l) => [l.id, l.seq]));
  const starts = new Map<number, string>();
  for (const p of proposed) {
    const seq = seqOf.get(p.firstId);
    const title = p.title.trim();
    if (seq !== undefined && title !== "" && !starts.has(seq)) starts.set(seq, title);
  }
  const sorted = [...starts].sort((a, b) => a[0] - b[0]).map(([firstSeq, title]) => ({ title, firstSeq }));
  if (sorted.length === 0) return [{ title: "Session", firstSeq: lines[0]!.seq }];
  sorted[0]!.firstSeq = lines[0]!.seq;
  return sorted;
}

function cited(items: readonly NoteItem[], known: ReadonlySet<string>): NoteItem[] {
  return items
    .map((i) => ({ text: i.text.trim(), sourceSegmentIds: [...new Set(i.sourceSegmentIds)].filter((id) => known.has(id)) }))
    .filter((i) => i.text !== "");
}

/** Keeps the suggestions that can be shown and checked: a speaker of this
 *  session, backed by an existing line, at most one per speaker. */
export function usableSuggestions(proposed: readonly NameSuggestion[], speakers: readonly number[], lines: readonly SpokenLine[]): NameSuggestion[] {
  const known = new Set(lines.map((l) => l.id));
  const out = new Map<number, NameSuggestion>();
  for (const p of proposed) {
    if (p.name.trim() === "" || !speakers.includes(p.speaker) || !known.has(p.segmentId)) continue;
    const other = out.get(p.speaker);
    if (!other || (p.confident && !other.confident)) out.set(p.speaker, { ...p, name: p.name.trim().slice(0, 80) });
  }
  return [...out.values()].sort((a, b) => a.speaker - b.speaker);
}
