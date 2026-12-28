import type { SessionSpeakers, SpeakersStatus } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";

interface Props {
  sessionId: string;
  speakers: SessionSpeakers | undefined;
  /** The names, shown once there are speakers. */
  children?: React.ReactNode;
  /** Who spoke when was stored: load the session again. */
  onDone: () => void;
}

/** Tells a recording's speakers apart, given how many people there were. */
export function SpeakersPanel({ sessionId, speakers, onDone, children }: Props) {
  const [status, setStatus] = useState<SpeakersStatus>();
  const [people, setPeople] = useState(String(speakers?.expected ?? ""));
  const [error, setError] = useState<string>();

  useEffect(() => {
    const off = window.notetaker.onSpeakers((s) => {
      if (s.sessionId !== sessionId) return;
      setStatus(s);
      if (s.state === "done") onDone();
    });
    void send({ type: "speakers.status", sessionId });
    return () => off();
    // onDone only reloads this same session.
  }, [sessionId]);

  async function send(command: unknown) {
    setError(undefined);
    const r = await window.notetaker.speakers(command);
    if (r.ok) setStatus(r.status);
    else setError(errorCopy(r.code));
  }

  if (!status || status.state === "none") return null;
  const percent = Math.floor(status.progress * 100);
  const problem = error ?? (status.lastError !== undefined ? errorCopy(status.lastError) : undefined);
  const found = new Set(speakers?.turns.map((t) => t.speaker)).size;

  return (
    <section className="panel" id="speakers-panel">
      <h2>Speakers</h2>
      {status.state === "done" && children}
      {status.state === "running" ? (
        <div className="transcription">
          <div className="progress-row">
            <progress max={1} value={status.progress} aria-label="Progress of telling speakers apart" />
            <span className="mono small">{percent}%</span>
            <button onClick={() => void send({ type: "speakers.stop", sessionId })}>Stop</button>
          </div>
          <p className="muted small">{status.phase === "download" ? "Downloading the voice models (46 MB, once)." : "Listening for who speaks when, on this laptop."}</p>
        </div>
      ) : (
        <form
          className="transcription"
          onSubmit={(e) => {
            e.preventDefault();
            void send({ type: "speakers.start", sessionId, ...(people !== "" && { expected: Number(people) }) });
          }}
        >
          {problem && <p role="alert" className="warn">{problem}</p>}
          {status.state === "done" && <p className="muted small">Found {found}. If that is wrong, change the number; that takes a moment, not another run.</p>}
          <label className="row">
            People talking
            <input type="number" min={1} max={20} value={people} placeholder="?" onChange={(e) => setPeople(e.target.value)} />
          </label>
          <button type="submit">{status.state === "done" ? "Group again" : status.state === "partial" ? `Continue (${percent}%)` : "Find speakers"}</button>
        </form>
      )}
    </section>
  );
}
