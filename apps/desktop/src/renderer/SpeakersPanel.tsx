import type { SessionSpeakers, SpeakersStatus } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";

interface Props {
  sessionId: string;
  speakers: SessionSpeakers | undefined;
  /** The names, once the speakers are told apart; they place this panel beside them. */
  names?: (regroup: React.ReactNode) => React.ReactNode;
  /** Who spoke when was stored: load the session again. */
  onDone: () => void;
}

/** Tells a recording's speakers apart, given how many people there were. */
export function SpeakersPanel({ sessionId, speakers, onDone, names }: Props) {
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

  if (!status) return null;
  if (status.state === "none") return <p className="muted">This session has no recording to listen to, so its speakers can't be told apart.</p>;
  const percent = Math.floor(status.progress * 100);
  const problem = error ?? (status.lastError !== undefined ? errorCopy(status.lastError) : undefined);
  const found = new Set(speakers?.turns.map((t) => t.speaker)).size;
  const done = status.state === "done";

  const panel =
    status.state === "running" ? (
      <section className="panel stack" aria-labelledby="speakers-h">
        <h2 id="speakers-h">Telling the speakers apart</h2>
        <div className="progress-row">
          <progress max={1} value={status.progress} aria-label="Progress of telling speakers apart" />
          <span className="mono small">{percent}%</span>
          <button onClick={() => void send({ type: "speakers.stop", sessionId })}>Stop</button>
        </div>
        <p className="muted small">{status.phase === "download" ? "Downloading the voice models (46 MB, once)." : "Listening for who speaks when, on this laptop."}</p>
      </section>
    ) : (
      <form
        className="panel stack"
        aria-labelledby="speakers-h"
        onSubmit={(e) => {
          e.preventDefault();
          void send({ type: "speakers.start", sessionId, ...(people !== "" && { expected: Number(people) }) });
        }}
      >
        <h2 id="speakers-h">{done ? "Wrong number of people?" : "Who spoke when?"}</h2>
        {problem && <p role="alert" className="notice warn">{problem}</p>}
        {!done && <p className="muted">Notetaker listens to the recording on this laptop and tells the voices apart. Say how many people talked if you know.</p>}
        <div className="field">
          <label htmlFor="people-talking">People talking</label>
          <input id="people-talking" className="short" type="number" min={1} max={20} value={people} placeholder="?" onChange={(e) => setPeople(e.target.value)} />
        </div>
        <div className="buttons">
          <button type="submit" className={done ? undefined : "primary"}>
            {done ? "Group again" : status.state === "partial" ? `Continue (${percent}%)` : "Find speakers"}
          </button>
        </div>
        {done && <p className="muted small">Found {found}. If that is wrong, change the number; that takes a moment, not another run.</p>}
      </form>
    );

  return done && names ? names(panel) : <div className="doc">{panel}</div>;
}
