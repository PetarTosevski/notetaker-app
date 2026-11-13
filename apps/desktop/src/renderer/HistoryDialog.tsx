import type { Session, SessionRecord } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";
import { formatOffset } from "./transcript-state.js";

interface Props {
  onOpen: (record: SessionRecord) => void;
  onClose: () => void;
}

function describe(s: Session): string {
  const when = new Date(s.startedAt ?? s.createdAt).toLocaleString();
  const length = s.startedAt !== undefined && s.endedAt !== undefined ? ` · ${formatOffset(s.endedAt - s.startedAt)}` : "";
  const state = s.status === "done" ? "" : s.status === "failed" ? " · failed" : " · interrupted";
  return `${when}${length}${state}`;
}

/** Stored sessions, newest first; opening one shows it read-only. */
export function HistoryDialog({ onOpen, onClose }: Props) {
  const [sessions, setSessions] = useState<Session[]>();
  const [message, setMessage] = useState<string>();

  useEffect(() => {
    void window.notetaker.query({ type: "sessions.list" }).then((r) => {
      if (!r.ok) return setMessage(errorCopy(r.code));
      if ("sessions" in r) setSessions(r.sessions);
    });
  }, []);

  async function open(id: string) {
    const r = await window.notetaker.query({ type: "sessions.get", sessionId: id });
    if (!r.ok) return setMessage(errorCopy(r.code));
    if ("record" in r) onOpen(r.record);
  }

  return (
    <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="history-title">
      <div className="dialog-body">
        <h2 id="history-title">Past sessions</h2>
        {message && <p role="alert">{message}</p>}
        {sessions === undefined && !message && <p className="muted">Loading…</p>}
        {sessions?.length === 0 && <p className="muted">No sessions yet.</p>}
        <ul className="history">
          {sessions?.map((s) => (
            <li key={s.id}>
              <button className="history-item" onClick={() => void open(s.id)}>
                <strong>{s.title || "Untitled session"}</strong>
                <span className="muted">{describe(s)}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="dialog-actions">
          <button onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
