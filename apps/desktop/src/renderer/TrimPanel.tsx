import type { Trim } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";
import { formatDuration } from "./sessions.js";
import { formatOffset, parseOffset } from "./transcript-state.js";

interface Props {
  sessionId: string;
  /** Length of the session, pauses included. */
  lengthMs: number;
  onPlay: (ms: number) => void;
}

/** Which part of a recording gets transcribed. The app listens for where
 *  people start and stop talking and uses that; changing it is optional. */
export function TrimPanel({ sessionId, lengthMs, onPlay }: Props) {
  /** undefined while the app is still listening. */
  const [trim, setTrim] = useState<Trim | null>();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string>();

  async function find(again: boolean) {
    setError(undefined);
    setTrim(undefined);
    const r = await window.notetaker.autoTrim(sessionId, again);
    if (r.ok) setTrim(r.trim);
    else setError(errorCopy(r.code));
  }
  async function choose(next: Trim | null) {
    setError(undefined);
    const r = await window.notetaker.setTrim(sessionId, next);
    if (!r.ok) return setError(errorCopy(r.code));
    setTrim(r.trim);
    setEditing(false);
  }
  useEffect(() => {
    void find(false);
  }, [sessionId]);

  if (error) return <p role="alert" className="warn">{error}</p>;
  if (trim === undefined) {
    return (
      <div className="progress-row">
        <progress aria-label="Listening for dead time" />
        <span className="muted small">Listening for where the session starts and ends…</span>
      </div>
    );
  }
  if (editing) return <TrimEditor trim={trim ?? { startMs: 0, endMs: lengthMs }} onPlay={onPlay} onSave={(t) => void choose(t)} onCancel={() => setEditing(false)} />;
  return (
    <div className="trim-line">
      <span>
        {trim ? (
          <>
            <strong>
              {formatOffset(trim.startMs)} – {formatOffset(trim.endMs)}
            </strong>{" "}
            <span className="muted">({formatDuration(trim.endMs - trim.startMs)}). The dead time around it is left out.</span>
          </>
        ) : (
          <span className="muted">The whole recording is used.</span>
        )}
      </span>
      <button type="button" className="link" onClick={() => setEditing(true)}>
        Adjust
      </button>
      {trim ? (
        <button type="button" className="link" onClick={() => void choose(null)}>
          Use everything
        </button>
      ) : (
        <button type="button" className="link" onClick={() => void find(true)}>
          Find dead time
        </button>
      )}
    </div>
  );
}

function TrimEditor({ trim, onPlay, onSave, onCancel }: { trim: Trim; onPlay: (ms: number) => void; onSave: (trim: Trim) => void; onCancel: () => void }) {
  const [from, setFrom] = useState(formatOffset(trim.startMs));
  const [to, setTo] = useState(formatOffset(trim.endMs));
  const startMs = parseOffset(from);
  const endMs = parseOffset(to);
  const valid = startMs !== undefined && endMs !== undefined && endMs > startMs;
  const row = (label: string, value: string, set: (v: string) => void, playAt: number | undefined) => (
    <div className="trim-row">
      <label>
        <span>{label}</span>
        <input className="mono" value={value} aria-invalid={parseOffset(value) === undefined} onChange={(e) => set(e.target.value)} />
      </label>
      <button type="button" disabled={playAt === undefined} onClick={() => onPlay(Math.max(0, playAt!))}>
        Listen
      </button>
    </div>
  );
  return (
    <div className="trim-editor">
      {row("Starts at", from, setFrom, startMs)}
      {row("Ends at", to, setTo, endMs === undefined ? undefined : endMs - 10_000)}
      <div className="buttons">
        <button type="button" disabled={!valid} onClick={() => valid && onSave({ startMs, endMs })}>
          Save
        </button>
        <button type="button" className="link" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
