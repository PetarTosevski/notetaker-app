import type { Session, SettingsView } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { Skeleton } from "./icons.js";
import { countByProfile, durationMs, filterSessions, formatDuration, listSessions, statusLabel } from "./sessions.js";

interface Props {
  settings: SettingsView | undefined;
  onOpen: (id: string) => void;
  /** Go to the New session page; absent while a recording is on. */
  onNew?: (() => void) | undefined;
}

/** Stored sessions, newest first, filterable by profile and title. */
export function HistoryPage({ settings, onOpen, onNew }: Props) {
  const [sessions, setSessions] = useState<Session[]>();
  const [message, setMessage] = useState<string>();
  const [query, setQuery] = useState("");
  const [profile, setProfile] = useState("all");

  useEffect(() => {
    void listSessions(500).then((r) => ("message" in r ? setMessage(r.message) : setSessions(r.sessions)));
  }, []);

  const all = sessions ?? [];
  const counts = countByProfile(all);
  const shown = filterSessions(all, { query, profile });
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
            <p>{query.trim() ? `No title has “${query.trim()}” in it.` : "No sessions with this profile."}</p>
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
                  const status = statusLabel(s);
                  const ms = durationMs(s);
                  const story = s.profile === "ttrpg-session";
                  return (
                    <tr key={s.id}>
                      <th scope="row">
                        <button className={`title-link ${story ? "story" : ""}`} onClick={() => onOpen(s.id)}>
                          {s.title || "Untitled session"}
                        </button>
                        {status.tone === "warn" && <div className="muted small">The app closed mid-session. The transcript is saved up to that point.</div>}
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
