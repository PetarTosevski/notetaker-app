import type { Summary, SummaryStatus } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";

interface Props {
  sessionId: string;
  written: Summary | undefined;
  keySet: boolean;
  /** A summary was stored: load the session again. */
  onDone: () => void;
}

/** Has Claude summarize a transcribed session, on request only: it costs
 *  credits and sends the transcript to Claude. */
export function SummaryPanel({ sessionId, written, keySet, onDone }: Props) {
  const [status, setStatus] = useState<SummaryStatus>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    const off = window.notetaker.onSummary((s) => {
      if (s.sessionId !== sessionId) return;
      setStatus(s);
      if (s.state === "done" && s.lastError === undefined) onDone();
    });
    void send({ type: "summary.status", sessionId });
    return () => off();
    // onDone only reloads this same session.
  }, [sessionId]);

  async function send(command: unknown) {
    setError(undefined);
    const r = await window.notetaker.summary(command);
    if (r.ok) setStatus(r.status);
    else setError(errorCopy(r.code));
  }

  if (!keySet) return <p className="muted">Add an Anthropic API key in Settings to get a summary.</p>;
  if (status?.state === "running") {
    return (
      <div className="stack working">
        <strong role="status">Claude is writing the summary</strong>
        <div className="progress-row">
          <progress max={1} value={status.progress} aria-label="Summary progress" />
          <span className="percent">{Math.floor(status.progress * 100)}%</span>
        </div>
        <p className="muted small">The transcript text goes to Claude, never the audio. The transcript itself stays as it is.</p>
        <button onClick={() => void send({ type: "summary.stop", sessionId })}>Stop</button>
      </div>
    );
  }
  const problem = error ?? (status?.lastError !== undefined ? errorCopy(status.lastError) : undefined);
  return (
    <div className="stack">
      {problem && <p role="alert" className="notice err">{problem}</p>}
      <p className="muted small">{written?.model !== undefined ? `Written by ${written.model}. ` : ""}The transcript text goes to Claude, never the audio. Name the speakers first: the summary uses their names.</p>
      <div className="buttons">
        <button className={written ? undefined : "primary"} onClick={() => void send({ type: "summary.start", sessionId })}>
          {written ? "Write it again" : "Write the summary"}
        </button>
        <button onClick={() => void send({ type: "summary.start", sessionId, quality: "best" })}>With Opus (costs about twice as much)</button>
      </div>
    </div>
  );
}
