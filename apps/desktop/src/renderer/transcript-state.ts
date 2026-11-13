import type { Channel, NotetakerEvent, PartialTranscript, Session, TranscriptSegment } from "@notetaker/protocol";

export interface TranscriptState {
  session: Session | undefined;
  status: Session["status"] | "idle";
  segments: TranscriptSegment[];
  partials: Partial<Record<Channel, PartialTranscript>>;
  /** The last error, if any, by code (UI copy keys on the code: rule E3). */
  error: { code: string; fatal: boolean } | undefined;
}

export const initialTranscript: TranscriptState = {
  session: undefined,
  status: "idle",
  segments: [],
  partials: {},
  error: undefined,
};

/** Folds the session's events into what the transcript view shows. */
export function reduceTranscript(state: TranscriptState, event: NotetakerEvent): TranscriptState {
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
    case "summary.ready":
      return state;
  }
}

/** "01:02:03" or "02:03" for an offset in ms. */
export function formatOffset(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${two(h)}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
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
