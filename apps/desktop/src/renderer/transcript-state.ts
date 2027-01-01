export { formatOffset } from "@notetaker/core";
import type { Channel, NotesUpdate, NotetakerEvent, PartialTranscript, Session, SessionRecord, SessionSpeakers, Summary, TranscriptGap, TranscriptRepair, TranscriptSegment } from "@notetaker/protocol";

export interface TranscriptState {
  session: Session | undefined;
  status: Session["status"] | "idle";
  segments: TranscriptSegment[];
  partials: Partial<Record<Channel, PartialTranscript>>;
  /** Stretches the live transcript missed (the recording has them). */
  gaps: TranscriptGap[];
  /** Latest rolling notes (each update replaces the previous one). */
  notes: NotesUpdate | undefined;
  summary: Summary | undefined;
  /** Who spoke when, once worked out from the recording. */
  speakers: SessionSpeakers | undefined;
  /** The corrected reading of the transcript, once Claude made one. */
  repair: TranscriptRepair | undefined;
  /** The last error, if any, by code (UI copy keys on the code: rule E3). */
  error: { code: string; fatal: boolean } | undefined;
  /** The stored session as it was left when the app quit or crashed while
   *  recording it: what decides whether its recording can go on. */
  interrupted: Session | undefined;
}

export const initialTranscript: TranscriptState = {
  session: undefined,
  status: "idle",
  segments: [],
  partials: {},
  gaps: [],
  notes: undefined,
  summary: undefined,
  speakers: undefined,
  repair: undefined,
  error: undefined,
  interrupted: undefined,
};

/** A live event, or a stored session opened from history. */
export type TranscriptAction = NotetakerEvent | { type: "record.loaded"; record: SessionRecord }
  /** The error was read, or what it was about is being tried again. */
  | { type: "error.cleared" }
  /** The session that was already running when the window loaded. */
  | { type: "session.attached"; record: SessionRecord };

/** A stored session that never reached done/failed was interrupted (the
 *  app quit or crashed); it is shown as failed, never as live. */
export function stateFromRecord(record: SessionRecord): TranscriptState {
  const { session } = record;
  const status = session.status === "done" ? "done" : "failed";
  const interrupted = session.status === "done" || session.status === "failed" ? undefined : session;
  return { ...initialTranscript, session: { ...session, status }, status, segments: record.segments, gaps: record.gaps ?? [], notes: record.notes, summary: record.summary, speakers: record.speakers, repair: record.repair, interrupted };
}

/** Folds the session's events into what the transcript view shows. */
export function reduceTranscript(state: TranscriptState, event: TranscriptAction): TranscriptState {
  if (event.type === "record.loaded") return stateFromRecord(event.record);
  if (event.type === "session.attached") return { ...stateFromRecord(event.record), session: event.record.session, status: event.record.session.status, interrupted: undefined };
  // A fatal error is the session's end and stays.
  if (event.type === "error.cleared") return state.error && !state.error.fatal ? { ...state, error: undefined } : state;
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
    case "transcript.gap":
      return { ...state, gaps: [...state.gaps, event.gap] };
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

/** Names and words typed with commas or on lines of their own: "Ана, Black Mire". */
export function parseGlossary(input: string): string[] {
  const terms = input
    .split(/[,;\n]+/)
    .map((t) => t.replace(/\s+/g, " ").trim())
    .filter((t) => t !== "");
  return [...new Set(terms)];
}

/** A moment of a session as the time of day: "00:27". */
export function clockTime(startedAt: number, offsetMs: number): string {
  const d = new Date(startedAt + offsetMs);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** "00:24" → how far into the session that is: the first time the clock
 *  shows it at or after the start. Undefined when it isn't a time. */
export function offsetAt(startedAt: number, clock: string): number | undefined {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(clock.trim());
  if (!m) return undefined;
  const at = new Date(startedAt);
  // The start's own minute counts as the start.
  const from = new Date(startedAt).setSeconds(0, 0);
  at.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (at.getTime() < from) at.setDate(at.getDate() + 1);
  return Math.max(0, at.getTime() - startedAt);
}
