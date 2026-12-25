import type { Trim } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";
import { formatOffset, parseOffset } from "./transcript-state.js";

interface Props {
  sessionId: string;
  /** Length of the session, pauses included. */
  lengthMs: number;
  onPlay: (ms: number) => void;
}

/** Leaves out the dead time before and after a session. Only what gets
 *  transcribed changes; the recording stays whole. */
export function TrimPanel({ sessionId, lengthMs, onPlay }: Props) {
  const [saved, setSaved] = useState<Trim>();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();

  const show = (trim: Trim | undefined) => {
    setFrom(formatOffset(trim?.startMs ?? 0));
    setTo(formatOffset(trim?.endMs ?? lengthMs));
  };
  useEffect(() => {
    void window.notetaker.recordingParts(sessionId).then((r) => {
      if (!r.ok) return;
      setSaved(r.trim);
      show(r.trim);
    });
    // The length of a finished session doesn't change.
  }, [sessionId]);

  async function save(trim: Trim | null) {
    const r = await window.notetaker.recording({ type: "recording.trim", sessionId, trim });
    if (!r.ok) return setMessage(errorCopy(r.code));
    setSaved(trim ?? undefined);
    show(trim ?? undefined);
    setMessage(trim ? "Only this stretch will be transcribed." : "The whole recording will be transcribed.");
  }

  async function suggest() {
    setMessage(undefined);
    setBusy(true);
    const r = await window.notetaker.suggestTrim(sessionId);
    setBusy(false);
    if (!r.ok) return setMessage(errorCopy(r.code));
    if (!r.suggestion) return setMessage("People talk from start to end; there is nothing to cut.");
    show(r.suggestion);
    setMessage("Suggested. Play the ends to check, then press Use this stretch.");
  }

  const startMs = parseOffset(from);
  const endMs = parseOffset(to);
  const valid = startMs !== undefined && endMs !== undefined && endMs > startMs;
  return (
    <form
      className="transcription"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) void save({ startMs, endMs });
      }}
    >
      <div className="inline-form">
        <label>
          From <input className="mono time-input" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          to <input className="mono time-input" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <button type="button" disabled={startMs === undefined} onClick={() => onPlay(startMs!)}>
          Play start
        </button>
        <button type="button" disabled={endMs === undefined} onClick={() => onPlay(Math.max(0, endMs! - 10_000))}>
          Play last 10 s
        </button>
      </div>
      <div className="buttons">
        <button type="button" disabled={busy} onClick={() => void suggest()}>
          {busy ? "Listening…" : "Find dead time"}
        </button>
        <button type="submit" disabled={!valid}>
          Use this stretch
        </button>
        {saved && (
          <button type="button" className="link" onClick={() => void save(null)}>
            Use everything
          </button>
        )}
      </div>
      {message && <p role="status" className="muted small">{message}</p>}
    </form>
  );
}
