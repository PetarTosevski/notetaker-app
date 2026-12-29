import type { RepairLogStep, TranscriptRepair, TranscriptSegment } from "@notetaker/protocol";
import type { Clock } from "./ports.js";
import type { SpokenLine } from "./recording-summary.js";

/** A line as the repairer returns it: the line's id and how it should read. */
export interface RepairedLine {
  id: string;
  text: string;
}

/** Port: reads a stretch of a transcript and puts mis-heard words right.
 *  Returns only the lines it changes. Failures reject. */
export interface TranscriptRepairer {
  readonly model: string;
  repair(request: {
    /** The stretch to correct. */
    lines: readonly SpokenLine[];
    /** The lines just before it, to read on from; not to be corrected. */
    before: readonly SpokenLine[];
    /** Names and words that may be said, spelled right. */
    glossary: readonly string[];
  }): Promise<RepairedLine[]>;
}

/** Port: finished stretches survive a stop or a failure. */
export interface RepairLog {
  load(): Promise<RepairLogStep[]>;
  append(step: RepairLogStep): Promise<void>;
}

export interface RepairTranscriptOptions {
  sessionId: string;
  lines: readonly SpokenLine[];
  glossary: readonly string[];
  repairer: TranscriptRepairer;
  log: RepairLog;
  clock: Clock;
  /** Awaited before each request: throw to stop. */
  beforeStep?: () => Promise<void>;
  onProgress?: (fraction: number) => void;
}

/** Lines read in one request: enough to know what the talk is about, few
 *  enough that the answer stays short and a failure costs little. */
export const REPAIR_CHUNK_LINES = 80;
/** Lines before a stretch that are sent along for context. */
export const REPAIR_CONTEXT_LINES = 12;
/** Stretches are read side by side, this many at a time. */
const PARALLEL = 3;

/** A correction fixes words; it doesn't write a different line. One that
 *  is this much longer or shorter than what was heard is left out. */
const MAX_LENGTH_FACTOR = 1.6;
const SLACK_CHARS = 12;

/** The stretches a transcript is read in. */
export function repairChunks<L>(lines: readonly L[]): L[][] {
  const chunks: L[][] = [];
  for (let i = 0; i < lines.length; i += REPAIR_CHUNK_LINES) chunks.push(lines.slice(i, i + REPAIR_CHUNK_LINES));
  return chunks;
}

/**
 * What the repairer may change, whatever it returns: only lines of the
 * stretch it was given, each once, with text that is still the same line.
 * It can't add, remove, merge or reorder lines, because corrections are
 * kept by line id next to the transcript.
 */
export function acceptedRepairs(lines: readonly SpokenLine[], returned: readonly RepairedLine[]): RepairedLine[] {
  const heard = new Map(lines.map((l) => [l.id, l.text]));
  const accepted = new Map<string, string>();
  for (const r of returned) {
    const was = heard.get(r.id);
    const text = r.text.replace(/\s+/g, " ").trim();
    if (was === undefined || accepted.has(r.id) || text === "" || text === was.trim()) continue;
    const longest = Math.max(text.length, was.length);
    const shortest = Math.min(text.length, was.length);
    if (longest > shortest * MAX_LENGTH_FACTOR + SLACK_CHARS) continue;
    accepted.set(r.id, text);
  }
  return [...accepted].map(([id, text]) => ({ id, text }));
}

/**
 * One pass over a finished transcript, a stretch at a time. Every stretch
 * is read with the lines before it as they were heard, so stretches don't
 * depend on each other and a stopped pass goes on where it was.
 */
export async function repairTranscript(o: RepairTranscriptOptions): Promise<TranscriptRepair> {
  if (o.lines.length === 0) throw new Error("nothing to repair");
  const chunks = repairChunks(o.lines);
  const done = new Map<number, RepairedLine[]>();
  for (const step of await o.log.load()) if (step.index < chunks.length) done.set(step.index, step.lines);
  const report = () => o.onProgress?.(done.size / chunks.length);
  report();

  const todo = chunks.map((_, i) => i).filter((i) => !done.has(i));
  const worker = async () => {
    for (let i = todo.shift(); i !== undefined; i = todo.shift()) {
      await o.beforeStep?.();
      const lines = chunks[i]!;
      const first = i * REPAIR_CHUNK_LINES;
      const before = o.lines.slice(Math.max(0, first - REPAIR_CONTEXT_LINES), first);
      const repaired = acceptedRepairs(lines, await o.repairer.repair({ lines, before, glossary: o.glossary }));
      await o.log.append({ index: i, lines: repaired });
      done.set(i, repaired);
      report();
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length) }, worker));

  // Through the check again: a log from disk is input like any other.
  const lines = chunks.flatMap((chunk, i) => acceptedRepairs(chunk, done.get(i) ?? []));
  return { sessionId: o.sessionId, lines, model: o.repairer.model, createdAt: o.clock.now() };
}

/** The transcript as it reads with the corrections in place. The lines
 *  keep their ids, order and times. */
export function repairedSegments(segments: readonly TranscriptSegment[], repair: Pick<TranscriptRepair, "lines"> | undefined): TranscriptSegment[] {
  if (!repair || repair.lines.length === 0) return [...segments];
  const texts = new Map(repair.lines.map((l) => [l.id, l.text]));
  return segments.map((s) => {
    const text = texts.get(s.id);
    return text === undefined ? s : { ...s, text };
  });
}

/** A repairer for tests and for trying the app without a key: it changes
 *  the lines it is told to and remembers what it was asked. */
export class FakeTranscriptRepairer implements TranscriptRepairer {
  readonly model = "fake-repairer";
  readonly requests: { ids: string[]; before: string[]; glossary: string[] }[] = [];
  /** Rejects the request with this number (from 1), once. */
  failAt: number | undefined;

  constructor(private readonly fix: (line: SpokenLine) => string | undefined = () => undefined) {}

  async repair({ lines, before, glossary }: Parameters<TranscriptRepairer["repair"]>[0]): Promise<RepairedLine[]> {
    this.requests.push({ ids: lines.map((l) => l.id), before: before.map((l) => l.id), glossary: [...glossary] });
    if (this.failAt === this.requests.length) {
      this.failAt = undefined;
      throw new Error("the repairer is down");
    }
    return lines.flatMap((l) => {
      const text = this.fix(l);
      return text === undefined ? [] : [{ id: l.id, text }];
    });
  }
}
