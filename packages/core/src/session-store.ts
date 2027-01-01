import type { NotesUpdate, NotetakerEvent, Session, SessionProgress, SessionRecord, SessionSpeakers, Summary, TranscriptGap, TranscriptRepair, TranscriptSegment } from "@notetaker/protocol";
import { speakerNames } from "./speakers.js";
import type { Clock } from "./ports.js";

/**
 * Where sessions are kept (rule A3: a port; the desktop app stores files,
 * tests use memory). Segments are append-only (rule 8); the session, notes
 * and summary are replaced by their latest version. Implementations pass
 * `describeSessionStoreContract`.
 */
export interface SessionStore {
  /** Creates the session, or replaces its snapshot if it exists. */
  putSession(session: Session): Promise<void>;
  appendSegment(segment: TranscriptSegment): Promise<void>;
  /** Adds a stretch the live transcript missed (append-only, like the lines). */
  appendGap(sessionId: string, gap: TranscriptGap): Promise<void>;
  /** Puts a new transcript in the place of the current one, all or nothing.
   *  Notes, summary, repair and gaps go with the old one, whose lines they cite;
   *  it is kept aside, never edited (rule 8). Speakers stay: they go by time. */
  replaceTranscript(session: Session, segments: readonly TranscriptSegment[]): Promise<void>;
  putNotes(notes: NotesUpdate): Promise<void>;
  putSummary(summary: Summary): Promise<void>;
  /** Replaces who spoke when. */
  putSpeakers(speakers: SessionSpeakers): Promise<void>;
  /** Replaces the corrected reading of the transcript; the transcript's
   *  own lines stay as they are. */
  putRepair(repair: TranscriptRepair): Promise<void>;
  /** Newest first (by createdAt). */
  list(limit: number): Promise<Session[]>;
  /** The same sessions in the same order, each with how far it has come. */
  overview(limit: number): Promise<SessionOverview[]>;
  get(sessionId: string): Promise<SessionRecord | undefined>;
}

export interface SessionOverview {
  session: Session;
  progress: SessionProgress;
}

/** How far a session has come, from what is stored of it. */
export function sessionProgress(sessionId: string, stored: { transcribed: boolean; speakers?: Pick<SessionSpeakers, "turns" | "renames"> | undefined; summary?: Pick<Summary, "keynote"> | undefined }): SessionProgress {
  const people = stored.speakers && new Set(stored.speakers.turns.map((t) => t.speaker));
  // A name given to a speaker that was merged away since doesn't count.
  const named = people && [...speakerNames(stored.speakers!).keys()].filter((speaker) => people.has(speaker)).length;
  return {
    sessionId,
    transcribed: stored.transcribed,
    ...(people && { people: people.size, named }),
    summarized: stored.summary !== undefined,
    ...(stored.summary?.keynote !== undefined && { keynote: stored.summary.keynote }),
  };
}

/** A store in memory, for tests and hosts without a disk. */
export class InMemorySessionStore implements SessionStore {
  private readonly records = new Map<string, SessionRecord>();
  /** Transcripts that were replaced, oldest first. */
  readonly replaced: SessionRecord[] = [];

  async putSession(session: Session): Promise<void> {
    const existing = this.records.get(session.id);
    this.records.set(session.id, { ...(existing ?? { segments: [] }), session: structuredClone(session) });
  }

  async appendSegment(segment: TranscriptSegment): Promise<void> {
    this.require(segment.sessionId).segments.push(structuredClone(segment));
  }

  async appendGap(sessionId: string, gap: TranscriptGap): Promise<void> {
    const record = this.require(sessionId);
    record.gaps = [...(record.gaps ?? []), structuredClone(gap)];
  }

  async replaceTranscript(session: Session, segments: readonly TranscriptSegment[]): Promise<void> {
    const old = this.require(session.id);
    this.replaced.push(old);
    this.records.set(session.id, structuredClone({ session, segments: [...segments], revision: (old.revision ?? 1) + 1, ...(old.speakers && { speakers: old.speakers }) }));
  }

  async putNotes(notes: NotesUpdate): Promise<void> {
    this.require(notes.sessionId).notes = structuredClone(notes);
  }

  async putSummary(summary: Summary): Promise<void> {
    this.require(summary.sessionId).summary = structuredClone(summary);
  }

  async putSpeakers(speakers: SessionSpeakers): Promise<void> {
    this.require(speakers.sessionId).speakers = structuredClone(speakers);
  }

  async putRepair(repair: TranscriptRepair): Promise<void> {
    this.require(repair.sessionId).repair = structuredClone(repair);
  }

  async list(limit: number): Promise<Session[]> {
    return [...this.records.values()]
      .map((r) => structuredClone(r.session))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  async overview(limit: number): Promise<SessionOverview[]> {
    return (await this.list(limit)).map((session) => {
      const record = this.require(session.id);
      return { session, progress: sessionProgress(session.id, { transcribed: record.segments.length > 0, speakers: record.speakers, summary: record.summary }) };
    });
  }

  async get(sessionId: string): Promise<SessionRecord | undefined> {
    const record = this.records.get(sessionId);
    return record && structuredClone(record);
  }

  private require(sessionId: string): SessionRecord {
    const record = this.records.get(sessionId);
    if (!record) throw new Error(`session ${sessionId} was never stored`);
    return record;
  }
}

export interface SessionRecorderDeps {
  store: SessionStore;
  clock: Clock;
  /** Delivers a non-fatal STORE_WRITE_FAILED error event. */
  emit(event: NotetakerEvent): void;
}

/**
 * Writes a session's events to a SessionStore as they happen, in order
 * (rule A2: the session doesn't store; this subscribes). A failed write is
 * reported as a non-fatal STORE_WRITE_FAILED and recording continues. Hosts
 * call `pause`/`resume` snapshots themselves since those events carry no
 * session.
 */
export class SessionRecorder {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: SessionRecorderDeps) {}

  handle(event: NotetakerEvent): void {
    switch (event.type) {
      case "session.started":
      case "session.ended":
        this.write(event.sessionId, (s) => s.putSession(event.session));
        break;
      case "segment.final":
        this.write(event.sessionId, (s) => s.appendSegment(event.segment));
        break;
      case "transcript.gap":
        this.write(event.sessionId, (s) => s.appendGap(event.sessionId, event.gap));
        break;
      case "notes.updated":
        this.write(event.sessionId, (s) => s.putNotes(event.notes));
        break;
      case "summary.ready":
        this.write(event.sessionId, (s) => s.putSummary(event.summary));
        break;
      default:
        break;
    }
  }

  /** Stores a snapshot outside the event flow (pause, resume, failure). */
  snapshot(session: Session): void {
    this.write(session.id, (s) => s.putSession(session));
  }

  /** Resolves when every queued write has finished. Never rejects. */
  flushed(): Promise<void> {
    return this.queue;
  }

  private write(sessionId: string, op: (store: SessionStore) => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      try {
        await op(this.deps.store);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        this.deps.emit({ type: "error", sessionId, at: this.deps.clock.now(), code: "STORE_WRITE_FAILED", message, fatal: false });
      }
    });
  }
}
