import { Glossary, GLOSSARY_MAX_CHARS, type TranscriptionStatus } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";
import { formatDuration } from "./sessions.js";
import { TrimPanel } from "./TrimPanel.js";
import { parseGlossary, parseLanguages } from "./transcript-state.js";

interface Props {
  sessionId: string;
  /** When the session started, to show times of day. */
  startedAt: number;
  onPlay: (ms: number) => void;
  /** The transcript was written: load the session again. */
  onDone: () => void;
}

/** Turns a recorded session into a transcript, and shows how far it is. */
export function TranscriptionPanel({ sessionId, startedAt, onPlay, onDone }: Props) {
  const [status, setStatus] = useState<TranscriptionStatus>();
  const [languages, setLanguages] = useState<string>();
  const [names, setNames] = useState<string>();
  /** Audio in the chosen stretch, once known. */
  const [chosenMs, setChosenMs] = useState<number>();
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
    // One clip is a fraction of a percent: show that it moves.
    const fine = (Math.floor(status.progress * 1000) / 10).toFixed(1);
    const doing =
      status.phase === "trim"
        ? "Listening for where the session starts and ends…"
        : status.phase === "prepare"
          ? "Starting the speech model…"
          : status.remainingMs !== undefined
            ? `Finished in about ${formatDuration(status.remainingMs)}.`
            : "Working. The first result takes a minute or two.";
    return (
      <div className="transcription">
        <div className="progress-row">
          {status.phase === "transcribe" ? <progress max={1} value={status.progress} aria-label="Transcription progress" /> : <progress aria-label="Preparing" />}
          <span className="mono small">{fine}%</span>
          <button onClick={() => void send({ type: "transcription.stop", sessionId })}>Stop</button>
        </div>
        <p role="status">
          {status.doneMs !== undefined && status.totalMs !== undefined && (
            <>
              <strong>
                {formatDuration(status.doneMs)} of {formatDuration(status.totalMs)}
              </strong>{" "}
              of audio transcribed.{" "}
            </>
          )}
          {doing}
        </p>
        <p className="muted small">Keep the laptop plugged in and the lid open. You can stop and continue later.</p>
      </div>
    );
  }

  const text = languages ?? status.languages.join(", ");
  const namesText = names ?? (status.glossary ?? []).join(", ");
  const glossary = parseGlossary(namesText);
  const tooLong = !Glossary.safeParse(glossary).success;
  const problem = error ?? (status.lastError !== undefined ? errorCopy(status.lastError) : undefined);
  return (
    <form
      className="transcription"
      onSubmit={(e) => {
        e.preventDefault();
        void send({ type: "transcription.start", sessionId, languages: parseLanguages(text), glossary });
      }}
    >
      {problem && <p role="alert" className="warn">{problem}</p>}
      <TrimPanel sessionId={sessionId} startedAt={startedAt} onPlay={onPlay} onChosen={setChosenMs} />
      <div className="transcribe-row">
        <button type="submit" className="primary" disabled={tooLong}>
          {status.state === "partial" ? `Continue transcribing (${percent}%)` : chosenMs === undefined ? "Transcribe" : `Transcribe ${formatDuration(chosenMs)}`}
        </button>
        <label>
          <span className="muted small">Language</span>
          <input className="mono" value={text} placeholder="auto" title="Main language first, for example mk. Changing it starts over." onChange={(e) => setLanguages(e.target.value)} />
        </label>
      </div>
      <label className="glossary">
        <span className="muted small">Names and unusual words, with commas between them</span>
        <input value={namesText} placeholder="People, places, terms" aria-invalid={tooLong} onChange={(e) => setNames(e.target.value)} />
      </label>
      {tooLong && (
        <p role="alert" className="warn">
          The list is too long. Keep it under {GLOSSARY_MAX_CHARS} characters, with the words it gets wrong most.
        </p>
      )}
      {status.state === "partial" && <p className="muted small">Changed names count from here on; what is already transcribed stays.</p>}
      <p className="muted small">Runs on this laptop, and can take longer than what it transcribes.</p>
    </form>
  );
}
