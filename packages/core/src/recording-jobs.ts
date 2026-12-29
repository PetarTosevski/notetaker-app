import type { Channel } from "@notetaker/protocol";
import { NotetakerError } from "./errors.js";
import { withoutEcho } from "./echo.js";
import type { ClipLine, ClipLog, TranscriptLine } from "./recording-transcription.js";

/** A line with whoever the service heard saying it: a label that means the
 *  same person within one job only. */
export interface JobLine extends ClipLine {
  speaker?: string;
}

/**
 * Port: a service that transcribes a whole audio file as one job, which
 * goes on there while this app is closed. A job is named by the string
 * `submit` returns, so it can be asked about after a restart.
 */
export interface JobTranscriber {
  readonly id: string;
  readonly model?: string | undefined;
  /** The longest audio one job takes. */
  readonly maxJobMs: number;
  /** Hands the audio over. */
  submit(audio: { file: Blob; name: string }, options: { languages: readonly string[]; glossary?: readonly string[] }): Promise<string>;
  /** The lines, with times inside the file; undefined while it is not done.
   *  Rejects with STT_JOB_FAILED when the service gave up on the job. */
  result(job: string): Promise<JobLine[] | undefined>;
  /** Removes what the service keeps for the job. Never rejects. */
  discard(job: string): Promise<void>;
}

/** One stored audio file of a recording. */
export interface JobPart {
  id: string;
  channel: Channel;
  /** Where the file starts on the session's timeline. */
  startMs: number;
  durationMs: number;
}

/** Port: jobs that were handed over and whose result is not stored yet. */
export interface JobBook {
  get(partId: string): Promise<string | undefined>;
  set(partId: string, job: string | undefined): Promise<void>;
}

export interface TranscribeByJobsOptions {
  parts: readonly JobPart[];
  file(part: JobPart): Promise<Blob>;
  transcriber: JobTranscriber;
  /** A finished part is one entry: partId, 0, its length, all its lines. */
  log: ClipLog;
  jobs: JobBook;
  languages: readonly string[];
  glossary?: readonly string[];
  /** Only lines that start inside this stretch of the timeline are returned. */
  keep?: { startMs: number; endMs: number } | undefined;
  /** Between two looks at a job. Reject to stop: the job stays in the book. */
  wait(ms: number): Promise<void>;
  onProgress?: (state: { phase: "upload" | "wait"; doneMs: number; totalMs: number }) => void;
  warn?: (message: string) => void;
}

export interface SpeakerLine extends TranscriptLine {
  /** 1..N by who speaks first, when the service told speakers apart. */
  speaker?: number;
}

const POLL_MS = 3_000;
/** Looks at a job that may fail in a row (no network) before the run ends.
 *  The job stays in the book, so the next run asks again. */
const LOST_LOOKS = 20;
const SENDS = 2;

/**
 * Transcribes a recording with one job per stored file. A job that was
 * handed over before (the app was closed, the network went) is asked for
 * its result instead of being sent again. A job the service gave up on is
 * removed there and sent once more; after that the failure is passed on.
 */
export async function transcribeRecordingByJobs(o: TranscribeByJobsOptions): Promise<SpeakerLine[]> {
  const done = new Map((await o.log.load()).map((c) => [c.partId, c]));
  const totalMs = o.parts.reduce((n, p) => n + p.durationMs, 0);
  const speakers = new Map<string, number>();
  const all: (TranscriptLine & { label?: string })[] = [];
  let doneMs = 0;
  for (const part of [...o.parts].sort((a, b) => a.startMs - b.startMs)) {
    let result = done.get(part.id);
    if (!result) {
      const lines = await finished(o, part, doneMs, totalMs);
      result = {
        partId: part.id,
        startMs: 0,
        endMs: part.durationMs,
        lines: lines.map(({ speaker, ...l }) => ({ ...l, startMs: part.startMs + l.startMs, endMs: part.startMs + l.endMs, channel: part.channel, ...(speaker !== undefined && { speaker }) })),
      };
      await o.log.append(result);
      // Only now is the result safe here: forget the job, then remove it there.
      const job = await o.jobs.get(part.id);
      await o.jobs.set(part.id, undefined);
      if (job !== undefined) await o.transcriber.discard(job);
    }
    for (const { speaker, ...line } of result.lines) {
      // A label means a person within one file only.
      all.push({ ...line, ...(speaker !== undefined && { label: `${part.id}\n${speaker}` }) });
    }
    doneMs += part.durationMs;
  }
  const kept = withoutEcho(all.sort((a, b) => a.startMs - b.startMs)).filter((l) => !o.keep || (l.startMs >= o.keep.startMs && l.startMs < o.keep.endMs));
  return kept.map(({ label, ...line }) => {
    if (label === undefined) return line;
    if (!speakers.has(label)) speakers.set(label, speakers.size + 1);
    return { ...line, speaker: speakers.get(label)! };
  });
}

async function finished(o: TranscribeByJobsOptions, part: JobPart, doneMs: number, totalMs: number): Promise<JobLine[]> {
  for (let send = 1; ; send++) {
    let job = await o.jobs.get(part.id);
    if (job === undefined) {
      o.onProgress?.({ phase: "upload", doneMs, totalMs });
      job = await o.transcriber.submit({ file: await o.file(part), name: `${part.id}.webm` }, { languages: o.languages, ...(o.glossary?.length && { glossary: o.glossary }) });
      await o.jobs.set(part.id, job);
    }
    o.onProgress?.({ phase: "wait", doneMs, totalMs });
    try {
      return await awaited(o, job);
    } catch (e) {
      if (!(e instanceof NotetakerError) || e.code !== "STT_JOB_FAILED") throw e;
      await o.jobs.set(part.id, undefined);
      await o.transcriber.discard(job);
      if (send === SENDS) throw e;
      o.warn?.("transcription: the service gave up on the recording; sending it once more");
    }
  }
}

async function awaited(o: TranscribeByJobsOptions, job: string): Promise<JobLine[]> {
  for (let lost = 0; ; ) {
    try {
      const lines = await o.transcriber.result(job);
      if (lines) return lines;
      lost = 0;
    } catch (e) {
      // A failure with a code is the service's answer; anything else is the
      // way there, which may come back.
      if (e instanceof NotetakerError || ++lost === LOST_LOOKS) throw e;
    }
    await o.wait(POLL_MS);
  }
}

/** Who spoke when, from lines that carry a speaker. */
export function turnsOf(lines: readonly SpeakerLine[]): { channel: Channel; startMs: number; endMs: number; speaker: number }[] {
  return lines.flatMap((l) => (l.speaker === undefined ? [] : [{ channel: l.channel, startMs: l.startMs, endMs: Math.max(l.startMs, l.endMs), speaker: l.speaker }]));
}

/** A JobTranscriber for tests: every job is done at the first look unless
 *  told otherwise. */
export class FakeJobTranscriber implements JobTranscriber {
  readonly id = "fake-jobs";
  readonly model = "fake-1";
  maxJobMs = 5 * 3_600_000;
  readonly submitted: { name: string; bytes: number; languages: readonly string[]; glossary?: readonly string[] }[] = [];
  readonly discarded: string[] = [];
  /** Looks that answer "not done yet", per job. */
  looksNeeded = 0;
  /** Jobs (by number, from 1) the service gives up on. */
  failing = new Set<number>();
  /** Called at every look; throw to play a lost connection. */
  onLook: (job: string, look: number) => void = () => undefined;
  private readonly looks = new Map<string, number>();

  constructor(private readonly lines: (job: number) => JobLine[] = () => [{ text: "Line", startMs: 0, endMs: 1_000, speaker: "1" }]) {}

  submit(audio: { file: Blob; name: string }, options: { languages: readonly string[]; glossary?: readonly string[] }): Promise<string> {
    this.submitted.push({ name: audio.name, bytes: audio.file.size, languages: options.languages, ...(options.glossary && { glossary: options.glossary }) });
    return Promise.resolve(`job-${this.submitted.length}`);
  }

  result(job: string): Promise<JobLine[] | undefined> {
    const look = (this.looks.get(job) ?? 0) + 1;
    this.looks.set(job, look);
    const n = Number(job.slice(4));
    try {
      this.onLook(job, look);
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    if (this.failing.has(n)) return Promise.reject(new NotetakerError("STT_JOB_FAILED"));
    return Promise.resolve(look > this.looksNeeded ? this.lines(n) : undefined);
  }

  discard(job: string): Promise<void> {
    this.discarded.push(job);
    return Promise.resolve();
  }
}
