import { NO_STT_ENGINE } from "@notetaker/core";
import type { Chapter, SpeakersStatus, SummaryStatus, TranscriptionStatus, TranscriptSegment } from "@notetaker/protocol";

type Line = Pick<TranscriptSegment, "seq" | "startMs" | "endMs">;

/** One person's part in a session. */
export interface Talker {
  speaker: number;
  label: string;
  /** Colour class, shared with the transcript's names. */
  className: string;
  /** Length of their lines together. */
  ms: number;
  lines: number;
  /** Of all talk that has a speaker, 0..1. */
  share: number;
}

export function voiceClass(speaker: number): string {
  return `voice-${((speaker - 1) % 6) + 1}`;
}

export function speakerLabel(speaker: number, names: ReadonlyMap<number, string>): string {
  return names.get(speaker) ?? `Speaker ${speaker}`;
}

/** Who talked, most first. `voices[i]` is the speaker of `lines[i]`. */
export function talkers(lines: readonly Line[], voices: readonly (number | undefined)[], names: ReadonlyMap<number, string>): Talker[] {
  const found = new Map<number, { ms: number; lines: number }>();
  let total = 0;
  for (const [i, line] of lines.entries()) {
    const speaker = voices[i];
    if (speaker === undefined) continue;
    const ms = Math.max(0, line.endMs - line.startMs);
    const t = found.get(speaker) ?? { ms: 0, lines: 0 };
    found.set(speaker, { ms: t.ms + ms, lines: t.lines + 1 });
    total += ms;
  }
  return [...found]
    .map(([speaker, t]) => ({ speaker, label: speakerLabel(speaker, names), className: voiceClass(speaker), ...t, share: total > 0 ? t.ms / total : 0 }))
    .sort((a, b) => b.ms - a.ms || a.speaker - b.speaker);
}

/** A chapter names at most this many people... */
const CHAPTER_TALKERS = 4;
/** ...and only those with this part of its talk. */
const CHAPTER_SHARE = 0.1;

/** The people who carry a chapter, most talk first. */
export function chapterTalkers(chapter: Pick<Chapter, "firstSeq" | "lastSeq">, lines: readonly Line[], voices: readonly (number | undefined)[], names: ReadonlyMap<number, string>): Talker[] {
  const inside = lines.map((l, i) => ({ l, v: voices[i] })).filter(({ l }) => l.seq >= chapter.firstSeq && l.seq <= chapter.lastSeq);
  return talkers(inside.map((x) => x.l), inside.map((x) => x.v), names)
    .filter((t) => t.share >= CHAPTER_SHARE)
    .slice(0, CHAPTER_TALKERS);
}

/** The chapters a person talks in, with how long, most first. */
export function chaptersOf<C extends Pick<Chapter, "firstSeq" | "lastSeq">>(speaker: number, chapters: readonly C[], lines: readonly Line[], voices: readonly (number | undefined)[]): { chapter: C; ms: number }[] {
  return chapters
    .map((chapter) => ({
      chapter,
      ms: lines.reduce((ms, l, i) => (voices[i] === speaker && l.seq >= chapter.firstSeq && l.seq <= chapter.lastSeq ? ms + Math.max(0, l.endMs - l.startMs) : ms), 0),
    }))
    .filter((c) => c.ms > 0)
    .sort((a, b) => b.ms - a.ms);
}

/** The summary list that stands beside the summary itself: what people
 *  look for first after a session of that kind. */
const BESIDE: Readonly<Record<string, string>> = { meeting: "action-items", "ttrpg-session": "threads" };

/** The list shown beside the summary, when the profile has one and it has items. */
export function besideSummary<S extends { key: string; items: readonly unknown[] }>(profile: string, sections: readonly S[]): S | undefined {
  const key = BESIDE[profile];
  return sections.find((s) => s.key === key && s.items.length > 0);
}

/** How long each speaker talks, and their longest turn (to hear them by). */
export function voiceTalk<T extends { speaker: number; startMs: number; endMs: number }>(turns: readonly T[]): Map<number, { ms: number; longest: T }> {
  const found = new Map<number, { ms: number; longest: T }>();
  for (const turn of turns) {
    const ms = Math.max(0, turn.endMs - turn.startMs);
    const t = found.get(turn.speaker);
    found.set(turn.speaker, { ms: (t?.ms ?? 0) + ms, longest: t && t.longest.endMs - t.longest.startMs >= ms ? t.longest : turn });
  }
  return found;
}

/** Who made the transcript, in words, from the engine a session names. */
export function transcribedBy(engine: string, model: string | undefined): string {
  if (engine === NO_STT_ENGINE) return "Not transcribed";
  const who = engine.startsWith("soniox") ? "Soniox" : "This laptop";
  return model === undefined ? who : `${who} (${model})`;
}

// ------------------------------------------------------------------- steps

export type StepKey = "transcript" | "speakers" | "names" | "summary";
/** waiting: an earlier step comes first. todo: can be started now. */
type StepState = "waiting" | "todo" | "running" | "done";

interface Step {
  key: StepKey;
  title: string;
  state: StepState;
  /** 0..1 while running, when known. */
  progress?: number;
  note: string;
}

export interface StepsInput {
  lines: number;
  /** People found, once the speakers were told apart. */
  people: number | undefined;
  named: number;
  hasSummary: boolean;
  keySet: boolean;
  transcription: Pick<TranscriptionStatus, "state" | "progress"> | undefined;
  speakers: Pick<SpeakersStatus, "state" | "progress"> | undefined;
  summary: Pick<SummaryStatus, "state" | "progress"> | undefined;
}

const percent = (progress: number) => `${Math.floor(progress * 100)}%`;

/** What has been done to a finished session and what comes next, in order. */
export function sessionSteps(i: StepsInput): Step[] {
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const transcript: Step =
    i.transcription?.state === "running"
      ? { key: "transcript", title: "Transcript", state: "running", progress: i.transcription.progress, note: percent(i.transcription.progress) }
      : i.lines > 0
        ? { key: "transcript", title: "Transcript", state: "done", note: count(i.lines, "line", "lines") }
        : i.transcription?.state === "partial"
          ? { key: "transcript", title: "Transcript", state: "todo", note: `Stopped at ${percent(i.transcription.progress)}` }
          : i.transcription?.state === "ready"
            ? { key: "transcript", title: "Transcript", state: "todo", note: "Not started" }
            : { key: "transcript", title: "Transcript", state: "waiting", note: "No recording to transcribe" };
  const hasText = i.lines > 0;
  const speakers: Step =
    i.speakers?.state === "running"
      ? { key: "speakers", title: "Speakers", state: "running", progress: i.speakers.progress, note: percent(i.speakers.progress) }
      : i.people !== undefined
        ? { key: "speakers", title: "Speakers", state: "done", note: count(i.people, "person", "people") }
        : !hasText || i.speakers === undefined || i.speakers.state === "none"
          ? { key: "speakers", title: "Speakers", state: "waiting", note: hasText ? "Needs the recording" : "After the transcript" }
          : { key: "speakers", title: "Speakers", state: "todo", note: i.speakers.state === "partial" ? `Stopped at ${percent(i.speakers.progress)}` : "Not started" };
  const names: Step =
    i.people === undefined
      ? { key: "names", title: "Names", state: "waiting", note: "After the speakers" }
      : { key: "names", title: "Names", state: i.named >= i.people ? "done" : "todo", note: `${Math.min(i.named, i.people)} of ${i.people} named` };
  const summary: Step =
    i.summary?.state === "running"
      ? { key: "summary", title: "Summary", state: "running", progress: i.summary.progress, note: percent(i.summary.progress) }
      : i.hasSummary
        ? { key: "summary", title: "Summary", state: "done", note: "Written" }
        : !hasText
          ? { key: "summary", title: "Summary", state: "waiting", note: "After the transcript" }
          : !i.keySet
            ? { key: "summary", title: "Summary", state: "waiting", note: "Needs an Anthropic API key" }
            : { key: "summary", title: "Summary", state: "todo", note: "Not started" };
  return [transcript, speakers, names, summary];
}

/** The step to do now: the one that runs, else the first that can be started. */
export function currentStep(steps: readonly Step[]): StepKey | undefined {
  return (steps.find((s) => s.state === "running") ?? steps.find((s) => s.state === "todo"))?.key;
}

const words = (text: string) => text.toLocaleLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w !== "");

/** Whether a corrected line says other words than the line as it was heard,
 *  or only got punctuation and capital letters. */
export function wordsChanged(heard: string, corrected: string): boolean {
  const a = words(heard);
  const b = words(corrected);
  return a.length !== b.length || a.some((w, i) => w !== b[i]);
}
