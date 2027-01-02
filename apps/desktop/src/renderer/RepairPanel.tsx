import type { RepairStatus } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";

interface Props {
  sessionId: string;
  keySet: boolean;
  /** A repair was stored: load the session again. */
  onDone: () => void;
}

/** Has Claude put right what the speech recognition mis-heard, on request
 *  only: it costs credits and sends the transcript text to Claude. */
export function RepairPanel({ sessionId, keySet, onDone }: Props) {
  const [status, setStatus] = useState<RepairStatus>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    const off = window.notetaker.onRepair((s) => {
      if (s.sessionId !== sessionId) return;
      setStatus(s);
      if (s.state === "done" && s.lastError === undefined) onDone();
    });
    void send({ type: "repair.status", sessionId });
    return () => off();
    // onDone only reloads this same session.
  }, [sessionId]);

  async function send(command: unknown) {
    setError(undefined);
    const r = await window.notetaker.repair(command);
    if (r.ok) setStatus(r.status);
    else setError(errorCopy(r.code));
  }

  if (!keySet) return <p className="muted small tool">Add an Anthropic API key in Settings to have mis-heard words corrected.</p>;
  if (status?.state === "running") {
    return (
      <div className="tool working">
        <strong role="status">Claude is repairing words</strong>
        <div className="progress-row">
          <progress max={1} value={status.progress} aria-label="Repair progress" />
          <span className="percent">{Math.floor(status.progress * 100)}%</span>
        </div>
        <p className="muted small">The words as they were heard are kept. If you stop, it can continue from here later.</p>
        <button onClick={() => void send({ type: "repair.stop", sessionId })}>Stop</button>
      </div>
    );
  }
  const problem = error ?? (status?.lastError !== undefined ? errorCopy(status.lastError) : undefined);
  const done = status?.state === "done" || status?.changed !== undefined;
  return (
    <div className="tool">
      {problem && (
        <p role="alert" className="notice err">
          {problem}
        </p>
      )}
      <button onClick={() => void send({ type: "repair.start", sessionId })}>
        {status?.state === "partial" ? `Continue repairing (${Math.floor(status.progress * 100)}% done)` : done ? "Repair again" : "Repair mis-heard words"}
      </button>
      <p className="muted small">
        Claude reads the transcript and corrects words that were clearly mis-heard, spells names and English words right, and adds punctuation. It can get a word wrong: the text as it was heard is kept and can be shown at any time. The transcript text goes to Claude, never the audio.
      </p>
    </div>
  );
}
