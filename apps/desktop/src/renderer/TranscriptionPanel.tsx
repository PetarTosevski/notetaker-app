import type { TranscriptionStatus } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";
import { parseLanguages } from "./transcript-state.js";

interface Props {
  sessionId: string;
  /** The transcript was written: load the session again. */
  onDone: () => void;
}

/** Turns a recorded session into a transcript, and shows how far it is. */
export function TranscriptionPanel({ sessionId, onDone }: Props) {
  const [status, setStatus] = useState<TranscriptionStatus>();
  const [languages, setLanguages] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    const off = window.notetaker.onTranscription((s) => {
      if (s.sessionId !== sessionId) return;
      setStatus(s);
      if (s.state === "done") onDone();
    });
    void send({ type: "transcription.status", sessionId });
    return () => off();
    // onDone only reloads this same session.
  }, [sessionId]);

  async function send(command: unknown) {
    setError(undefined);
    const r = await window.notetaker.transcription(command);
    if (r.ok) setStatus(r.status);
    else setError(errorCopy(r.code));
  }

  if (!status || status.state === "none" || status.state === "done") return error ? <p role="alert">{error}</p> : <p className="muted">Nothing was transcribed.</p>;

  const percent = Math.floor(status.progress * 100);
  if (status.state === "running") {
    return (
      <div className="transcription">
        <div className="progress-row">
          <progress max={1} value={status.progress} aria-label="Transcription progress" />
          <span className="mono small">{percent}%</span>
          <button onClick={() => void send({ type: "transcription.stop", sessionId })}>Stop</button>
        </div>
        <p className="muted small">Transcribing on this laptop with {status.model}. It can take longer than the session itself; keep the laptop plugged in and awake. You can stop and continue later.</p>
      </div>
    );
  }

  const text = languages ?? status.languages.join(", ");
  const problem = error ?? (status.lastError !== undefined ? errorCopy(status.lastError) : undefined);
  return (
    <form
      className="transcription"
      onSubmit={(e) => {
        e.preventDefault();
        void send({ type: "transcription.start", sessionId, languages: parseLanguages(text) });
      }}
    >
      {problem && <p role="alert" className="warn">{problem}</p>}
      <div className="inline-form">
        <label>
          Language <input className="mono" value={text} placeholder="auto" onChange={(e) => setLanguages(e.target.value)} />
        </label>
        <button type="submit" className="primary">
          {status.state === "partial" ? `Continue transcribing (${percent}%)` : "Transcribe recording"}
        </button>
      </div>
      <p className="muted small">Main language first, for example mk. Changing it starts over.</p>
    </form>
  );
}
