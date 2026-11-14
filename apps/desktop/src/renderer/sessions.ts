import type { Session, SessionRecord } from "@notetaker/protocol";
import { errorCopy } from "./errors.js";

/** Stored sessions, newest first; or the message to show instead. */
export async function listSessions(limit = 100): Promise<{ sessions: Session[] } | { message: string }> {
  const r = await window.notetaker.query({ type: "sessions.list", limit });
  if (!r.ok) return { message: errorCopy(r.code) };
  return "sessions" in r ? { sessions: r.sessions } : { sessions: [] };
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

/** "2 h 31 min", "39 min", "45 s". */
export function formatDuration(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min === 0) return `${Math.floor(ms / 1000)} s`;
  const h = Math.floor(min / 60);
  return h > 0 ? `${h} h ${min % 60} min` : `${min} min`;
}

/** How a stored session's status reads in lists. Sessions that never
 *  finished were interrupted (the app quit or crashed). */
export function statusLabel(s: Pick<Session, "status">): { label: string; tone: "ok" | "err" | "warn" } {
  if (s.status === "done") return { label: "Done", tone: "ok" };
  if (s.status === "failed") return { label: "Failed", tone: "err" };
  return { label: "Interrupted", tone: "warn" };
}
