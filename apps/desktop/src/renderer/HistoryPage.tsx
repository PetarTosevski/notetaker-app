import type { Session, SettingsView } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { countByProfile, durationMs, filterSessions, formatDuration, listSessions, statusLabel } from "./sessions.js";

interface Props {
  settings: SettingsView | undefined;
  onOpen: (id: string) => void;
}

/** Stored sessions, newest first, filterable by profile and title. */
export function HistoryPage({ settings, onOpen }: Props) {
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
      <div className="page-grid history-grid">
        <nav className="filters" aria-label="Filter sessions">
          <button aria-pressed={profile === "all"} onClick={() => setProfile("all")}>
            All sessions <span className="count">{all.length}</span>
          </button>
          {profiles.map((p) => (
            <button key={p.id} aria-pressed={profile === p.id} onClick={() => setProfile(p.id)}>
              {p.title} <span className="count">{counts.get(p.id) ?? 0}</span>
            </button>
          ))}
        </nav>

        <div className="doc">
          <div className="history-head">
            <h1>History</h1>
            <input type="search" aria-label="Search sessions" placeholder="Search sessions" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          {message && <p role="alert">{message}</p>}
          {sessions === undefined && !message && <p className="muted">Loading…</p>}
          {sessions !== undefined && shown.length === 0 && <p className="muted">{all.length === 0 ? "No sessions yet." : "No sessions match."}</p>}
          {shown.length > 0 && (
            <table className="sessions">
              <thead>
                <tr>
                  <th scope="col">Title</th>
                  <th scope="col">Date</th>
                  <th scope="col">Duration</th>
                  <th scope="col">Profile</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((s) => {
                  const status = statusLabel(s);
                  const ms = durationMs(s);
                  return (
                    <tr key={s.id}>
                      <td>
                        <button className="link title-link" onClick={() => onOpen(s.id)}>
                          {s.title || "Untitled session"}
                        </button>
                        {status.tone === "warn" && <span className="muted small">The app closed mid-session. The transcript is saved up to that point.</span>}
                      </td>
                      <td>{new Date(s.startedAt ?? s.createdAt).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}</td>
                      <td className="mono">{ms === undefined ? "–" : formatDuration(ms)}</td>
                      <td>{titleOf(s.profile)}</td>
                      <td>
                        <span className={`badge ${status.tone}`}>{status.label}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          <p className="muted small">
            Sessions are stored on this laptop. {all.length} {all.length === 1 ? "session" : "sessions"}.
          </p>
        </div>
      </div>
    </div>
  );
}
