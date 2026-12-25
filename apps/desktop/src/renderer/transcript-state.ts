export { formatOffset } from "@notetaker/core";
import type { Channel, NotesUpdate, NotetakerEvent, PartialTranscript, Session, SessionRecord, SessionSpeakers, Summary, TranscriptSegment } from "@notetaker/protocol";

export interface TranscriptState {
  session: Session | undefined;
  status: Session["status"] | "idle";
  segments: TranscriptSegment[];
  partials: Partial<Record<Channel, PartialTranscript>>;
  /** Latest rolling notes (each update replaces the previous one). */
  notes: NotesUpdate | undefined;
  summary: Summary | undefined;
  /** Who spoke when, once worked out from the recording. */
  speakers: SessionSpeakers | undefined;
  /** The last error, if any, by code (UI copy keys on the code: rule E3). */
  error: { code: string; fatal: boolean } | undefined;
}

export const initialTranscript: TranscriptState = {
  session: undefined,
  status: "idle",
  segments: [],
  partials: {},
  notes: undefined,
  summary: undefined,
  speakers: undefined,
  error: undefined,
};

/** A live event, or a stored session opened from history. */
export type TranscriptAction = NotetakerEvent | { type: "record.loaded"; record: SessionRecord }
  /** The session that was already running when the window loaded. */
  | { type: "session.attached"; record: SessionRecord };

/** A stored session that never reached done/failed was interrupted (the
 *  app quit or crashed); it is shown as failed, never as live. */
export function stateFromRecord(record: SessionRecord): TranscriptState {
  const { session } = record;
  const status = session.status === "done" ? "done" : "failed";
  return { ...initialTranscript, session: { ...session, status }, status, segments: record.segments, notes: record.notes, summary: record.summary, speakers: record.speakers };
}

/** Folds the session's events into what the transcript view shows. */
export function reduceTranscript(state: TranscriptState, event: TranscriptAction): TranscriptState {
  if (event.type === "record.loaded") return stateFromRecord(event.record);
  if (event.type === "session.attached") return { ...stateFromRecord(event.record), session: event.record.session, status: event.record.session.status };
  if (state.session && event.sessionId !== state.session.id && event.type !== "session.started") return state;
  switch (event.type) {
    case "session.started":
      return { ...initialTranscript, session: event.session, status: event.session.status };
    case "session.paused":
      return { ...state, status: "paused" };
    case "session.resumed":
      return { ...state, status: "recording" };
    case "session.finalizing":
      return { ...state, status: "finalizing" };
    case "session.ended":
      return { ...state, session: event.session, status: event.session.status, partials: {} };
    case "segment.partial":
      return { ...state, partials: { ...state.partials, [event.partial.channel]: event.partial } };
    case "segment.final": {
      const partials = { ...state.partials };
      delete partials[event.segment.channel];
      return { ...state, segments: [...state.segments, event.segment], partials };
    }
    case "error":
      return {
        ...state,
        error: { code: event.code, fatal: event.fatal },
        ...(event.fatal && { status: "failed" as const, partials: {} }),
      };
    case "notes.updated":
      // Updates can't arrive out of order over IPC, but never go backwards.
      if (state.notes && event.notes.version <= state.notes.version) return state;
      return { ...state, notes: event.notes };
    case "summary.ready":
      return { ...state, summary: event.summary, error: state.error?.code.startsWith("SUMMARY_") ? undefined : state.error };
  }
}

/** "mk, EN , en" → ["mk", "en"]. Invalid codes are left to the main
 *  process to reject (it validates every command). */
export function parseLanguages(input: string): string[] {
  const codes = input
    .split(/[\s,]+/)
    .map((c) => c.trim().toLowerCase())
    .filter((c) => c !== "");
  return [...new Set(codes)];
}

/** "4:03:20" or "43:20" → ms; undefined when it isn't a time. */
export function parseOffset(input: string): number | undefined {
  const m = /^(?:(\d{1,3}):)?(\d{1,3}):([0-5]\d)$/.exec(input.trim());
  if (!m) return undefined;
  return ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000;
}
