import { NO_STT_ENGINE } from "@notetaker/core";
export { formatDuration } from "@notetaker/core";
import type { Session, SessionProgress, SessionRecord } from "@notetaker/protocol";
import { errorCopy } from "./errors.js";

/** Stored sessions, newest first, with how far each has come (by session
 *  id); or the message to show instead. */
export async function listSessions(limit = 100): Promise<{ sessions: Session[]; progress: Map<string, SessionProgress> } | { message: string }> {
  const r = await window.notetaker.query({ type: "sessions.list", limit });
  if (!r.ok) return { message: errorCopy(r.code) };
  return "sessions" in r ? { sessions: r.sessions, progress: new Map((r.progress ?? []).map((p) => [p.sessionId, p])) } : { sessions: [], progress: new Map() };
}

/** One stored session; or the message to show instead. */
export async function loadSession(id: string): Promise<{ record: SessionRecord } | { message: string }> {
  const r = await window.notetaker.query({ type: "sessions.get", sessionId: id });
  if (!r.ok) return { message: errorCopy(r.code) };
  return "record" in r ? { record: r.record } : { message: errorCopy("SESSION_NOT_FOUND") };
}

/** Recording length, when the session has both ends. */
export function durationMs(s: Pick<Session, "startedAt" | "endedAt">): number | undefined {
  return s.startedAt !== undefined && s.endedAt !== undefined ? s.endedAt - s.startedAt : undefined;
}

/** How a stored session's status reads in lists. Sessions that never
 *  finished were interrupted (the app quit or crashed). */
export function statusLabel(s: Pick<Session, "status" | "sttEngine">): { label: string; tone: "ok" | "err" | "warn" } {
  // Recorded and saved, but not turned into text yet.
  if (s.status === "done") return { label: s.sttEngine === NO_STT_ENGINE ? "Recorded" : "Done", tone: "ok" };
  if (s.status === "failed") return { label: "Failed", tone: "err" };
  return { label: "Interrupted", tone: "warn" };
}

/** Sessions matching a search (title, case-insensitive) and a profile
 *  ("all" for any). */
export function filterSessions<S extends Pick<Session, "title" | "profile">>(sessions: readonly S[], { query, profile, only }: { query: string; profile: string; /** Keep only these, e.g. the unfinished ones. */ only?: (session: S) => boolean }): S[] {
  const q = query.trim().toLocaleLowerCase();
  return sessions.filter((s) => (profile === "all" || s.profile === profile) && (q === "" || s.title.toLocaleLowerCase().includes(q)) && (only?.(s) ?? true));
}

/** How many sessions each profile has. */
export function countByProfile(sessions: readonly Pick<Session, "profile">[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const s of sessions) counts.set(s.profile, (counts.get(s.profile) ?? 0) + 1);
  return counts;
}

const STEP_DOING: Record<NonNullable<SessionProgress["running"]>["step"], string> = { transcript: "Transcribing", speakers: "Finding the speakers", summary: "Writing the summary", repair: "Repairing words" };

/** What a session's row in History says. */
export interface SessionState {
  label: string;
  tone: "ok" | "err" | "warn";
  /** A sentence under the title: the keynote, or what is left to do. */
  line?: string;
  /** Something is still to be done, or is being done. */
  unfinished: boolean;
}

/**
 * How a stored session reads in History: what runs on it now, else the
 * next thing to do (transcribe, find the speakers, name them, summarize),
 * else that it is done. Without progress (a host that doesn't tell) it is
 * the plain status.
 */
export function sessionState(s: Pick<Session, "status" | "sttEngine">, progress: SessionProgress | undefined): SessionState {
  if (progress?.running) {
    const { step, progress: done } = progress.running;
    // A summary and a repair have no steady measure of how far they are.
    const percent = (step === "transcript" || step === "speakers") && done > 0 ? `, ${Math.floor(done * 100)}%` : "";
    return { label: `${STEP_DOING[step]}${percent}`, tone: "warn", line: "Being worked on now. You can go on using the app.", unfinished: true };
  }
  const plain = statusLabel(s);
  if (s.status === "failed") return { ...plain, unfinished: false };
  if (s.status !== "done") return { ...plain, line: "The app closed mid-session. What was recorded up to then is saved.", unfinished: true };
  if (!progress) return { ...plain, unfinished: false };
  if (progress.summarized) return { label: "Summary ready", tone: "ok", ...(progress.keynote !== undefined && { line: progress.keynote }), unfinished: false };
  if (!progress.transcribed) return { label: "Recorded", tone: "warn", line: "Recorded. Not transcribed yet.", unfinished: true };
  if (progress.people === undefined) return { label: "Find the speakers", tone: "warn", line: "Transcribed. The speakers aren't told apart yet.", unfinished: true };
  const unnamed = progress.people - (progress.named ?? 0);
  if (unnamed > 0) return { label: "Name the speakers", tone: "warn", line: `Transcribed. ${unnamed === 1 ? "1 voice has" : `${unnamed} voices have`} no name yet.`, unfinished: true };
  return { label: "Write the summary", tone: "warn", line: "Transcribed and named. No summary yet.", unfinished: true };
}
