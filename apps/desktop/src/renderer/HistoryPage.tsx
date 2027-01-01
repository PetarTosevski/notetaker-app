import type { Session, SessionProgress, SettingsView } from "@notetaker/protocol";
import { useEffect, useMemo, useState } from "react";
import { Skeleton } from "./icons.js";
import { countByProfile, durationMs, filterSessions, formatDuration, listSessions, sessionState } from "./sessions.js";

/** The filter that is no profile: sessions with something left to do. */
const UNFINISHED = "unfinished";

interface Props {
  settings: SettingsView | undefined;
  onOpen: (id: string) => void;
  /** Go to the New session page; absent while a recording is on. */
  onNew?: (() => void) | undefined;
}

/** Stored sessions, newest first, filterable by profile and title. */
export function HistoryPage({ settings, onOpen, onNew }: Props) {
  const [sessions, setSessions] = useState<Session[]>();
  const [progress, setProgress] = useState<ReadonlyMap<string, SessionProgress>>(new Map());
  const [message, setMessage] = useState<string>();
  const [query, setQuery] = useState("");
  const [profile, setProfile] = useState("all");

  useEffect(() => {
    void listSessions(500).then((r) => {
      if ("message" in r) return setMessage(r.message);
      setProgress(r.progress);
      setSessions(r.sessions);
    });
  }, []);

  const all = useMemo(() => sessions ?? [], [sessions]);
  const counts = countByProfile(all);
  const states = useMemo(() => new Map(all.map((s) => [s.id, sessionState(s, progress.get(s.id))])), [all, progress]);
  const unfinished = all.filter((s) => states.get(s.id)?.unfinished).length;
  const shown = profile === UNFINISHED ? filterSessions(all, { query, profile: "all", only: (s) => states.get(s.id)?.unfinished ?? false }) : filterSessions(all, { query, profile });
  const profiles = settings?.profiles ?? [];
  const titleOf = (id: string) => profiles.find((p) => p.id === id)?.title ?? id;

  return (
    <div className="page">
      <div className="history">
        <div className="history-head">
          <h1>History</h1>
          <input type="search" aria-label="Search sessions" placeholder="Search titles" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <div className="filters" role="group" aria-label="Filter sessions">
          <button aria-pressed={profile === "all"} onClick={() => setProfile("all")}>
            All <span className="count">{all.length}</span>
          </button>
          {profiles.map((p) => (
            <button key={p.id} aria-pressed={profile === p.id} onClick={() => setProfile(p.id)}>
              {p.title} <span className="count">{counts.get(p.id) ?? 0}</span>
            </button>
          ))}
          <button aria-pressed={profile === UNFINISHED} onClick={() => setProfile(UNFINISHED)}>
            Not finished <span className="count">{unfinished}</span>
          </button>
        </div>
        {message && (
          <div role="alert" className="notice err">
            {message} Your sessions are still on this laptop.
          </div>
        )}
        {sessions === undefined && !message && (
          <div className="state" aria-busy>
            <Skeleton lines={5} />
            <p role="status" className="small">
              Reading your sessions.
            </p>
          </div>
        )}
        {sessions !== undefined && all.length === 0 && (
          <section className="state" aria-labelledby="no-sessions">
            <h2 id="no-sessions">No sessions yet</h2>
            <p>Everything you record or import shows up here, newest first.</p>
            {onNew && (
              <button className="primary" onClick={onNew}>
                New session
              </button>
            )}
          </section>
        )}
        {all.length > 0 && shown.length === 0 && (
          <section className="state" aria-label="Nothing matches">
            <p>{query.trim() ? `No title has “${query.trim()}” in it.` : profile === UNFINISHED ? "Every session is finished: transcribed, named and summarized." : "No sessions with this profile."}</p>
            <button
              onClick={() => {
                setQuery("");
                setProfile("all");
              }}
            >
              {query.trim() ? "Clear the search" : "Show all sessions"}
            </button>
          </section>
        )}
        {shown.length > 0 && (
          <div className="table-scroll">
            <table className="sessions">
              <thead>
                <tr>
                  <th scope="col">Session</th>
                  <th scope="col">Profile</th>
                  <th scope="col">Date</th>
                  <th scope="col">Length</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((s) => {
                  const status = states.get(s.id)!;
                  const ms = durationMs(s);
                  const story = s.profile === "ttrpg-session";
                  return (
                    <tr key={s.id}>
                      <th scope="row">
                        <button className={`title-link ${story ? "story" : ""}`} onClick={() => onOpen(s.id)}>
                          {s.title || "Untitled session"}
                        </button>
                        {status.line !== undefined && <div className="muted small under-title">{status.line}</div>}
                      </th>
                      <td>
                        <span className={`badge ${story ? "gold" : ""}`}>{titleOf(s.profile)}</span>
                      </td>
                      <td className="nowrap">{new Date(s.startedAt ?? s.createdAt).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}</td>
                      <td className="nowrap">{ms === undefined ? "–" : formatDuration(ms)}</td>
                      <td>
                        <span className={`badge ${status.tone}`}>{status.label}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {all.length > 0 && (
          <p className="muted small">
            {all.length} {all.length === 1 ? "session" : "sessions"}, kept on this laptop.
          </p>
        )}
      </div>
    </div>
  );
}
