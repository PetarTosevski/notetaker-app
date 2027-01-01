import { Glossary, GLOSSARY_MAX_CHARS, type TranscriptionStatus } from "@notetaker/protocol";
import { useEffect, useId, useState } from "react";
import { errorCopy } from "./errors.js";
import { estimateCopy } from "./estimate.js";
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
  /** The session has a transcript: offer to make a new one. */
  again?: boolean;
}

/** Turns a recorded session into a transcript, and shows how far it is. */
export function TranscriptionPanel({ sessionId, startedAt, onPlay, onDone, again = false }: Props) {
  const [status, setStatus] = useState<TranscriptionStatus>();
  const [languages, setLanguages] = useState<string>();
  const [names, setNames] = useState<string>();
  /** The way picked here; until then the one the app would use. */
  const [picked, setPicked] = useState<string>();
  /** Asked to transcribe again. */
  const [asked, setAsked] = useState(false);
  /** Audio in the chosen stretch, once known. */
  const [chosenMs, setChosenMs] = useState<number>();
  const [error, setError] = useState<string>();
  const fieldId = useId();

  useEffect(() => {
    const off = window.notetaker.onTranscription((s) => {
      if (s.sessionId !== sessionId) return;
      setStatus(s);
      if (s.state !== "done" || s.lastError !== undefined) return;
      setAsked(false);
      onDone();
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

  const problem = error ?? (status?.lastError !== undefined ? errorCopy(status.lastError) : undefined);
  if (again) {
    if (!status || status.state === "none") return null;
    if (status.state === "done" && !asked) {
      return (
        <div className="tool">
          {problem && <p role="alert" className="notice err">{problem}</p>}
          <button onClick={() => setAsked(true)}>Transcribe again…</button>
        </div>
      );
    }
  } else if (!status || status.state === "none" || status.state === "done") return error ? <p role="alert" className="notice err">{error}</p> : <p className="muted">Nothing was transcribed.</p>;

  const percent = Math.floor(status.progress * 100);
  // While it runs only the name is known; "soniox" is the one that uploads.
  const cloud = status.engines?.find((e) => e.id === status.engine)?.cloud ?? status.engine === "soniox";
  if (status.state === "running") {
    // One clip is a fraction of a percent: show that it moves.
    const fine = (Math.floor(status.progress * 1000) / 10).toFixed(1);
    const doing =
      status.phase === "trim"
        ? "Listening for where the session starts and ends…"
        : status.phase === "upload"
          ? "Uploading the recording to Soniox…"
          : status.phase === "wait"
            ? "Soniox is transcribing it. A long recording takes some minutes; you can close the app and continue later."
        : status.phase === "prepare"
          ? cloud
            ? "Connecting to Soniox…"
            : "Starting the speech model…"
          : status.remainingMs !== undefined
            ? `Finished in about ${formatDuration(status.remainingMs)}.`
            : cloud
              ? "Uploading and waiting for the first result."
              : "Working. The first result takes a minute or two.";
    return (
      <section className="panel progress-panel" aria-labelledby="transcribing-h">
        <div className="progress-head">
          <h2 id="transcribing-h">{cloud ? "Soniox is transcribing" : "This laptop is transcribing"}</h2>
          {status.phase === "transcribe" && <span className="mono big-number">{fine}%</span>}
        </div>
        {status.phase === "transcribe" ? <progress max={1} value={status.progress} aria-label="Transcription progress" /> : <progress aria-label="Preparing" />}
        <p role="status" className="lead">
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
        {status.inPieces && <p className="warn small">Soniox could not take the recording whole, so it goes in five-minute pieces. Speakers then have to be found on this laptop afterwards.</p>}
        <div className="row">
          <button onClick={() => void send({ type: "transcription.stop", sessionId })}>Stop</button>
          <p className="muted small grow">{cloud ? "Keep the laptop online and the lid open." : "Keep the laptop plugged in and the lid open."} You can stop and continue later.</p>
        </div>
      </section>
    );
  }

  const text = languages ?? status.languages.join(", ");
  const namesText = names ?? (status.glossary ?? []).join(", ");
  const glossary = parseGlossary(namesText);
  const tooLong = !Glossary.safeParse(glossary).success;
  const engines = status.engines ?? [];
  const chosen = engines.find((e) => e.id === (picked ?? status.engine));
  const elsewhere = chosen?.cloud ?? false;
  // A started transcript is one way's work: another way starts over.
  const startsOver = status.state === "partial" && chosen !== undefined && chosen.id !== status.engine;
  /** Audio a way still has to go through: what is left of the chosen
   *  stretch for the way that made a start, all of it for another. */
  const audioFor = (id: string) => {
    const all = chosenMs ?? status.audioMs;
    return all === undefined ? undefined : status.state === "partial" && id === status.engine ? all * (1 - status.progress) : all;
  };
  return (
    <form
      className="setup-form"
      onSubmit={(e) => {
        e.preventDefault();
        void send({ type: "transcription.start", sessionId, languages: parseLanguages(text), glossary, again, ...(chosen && { engine: chosen.id }) });
      }}
    >
      {problem && <p role="alert" className="notice err">{problem}</p>}
      {again ? (
        <p>
          Makes a new transcript of the same recording. The one below stays until the new one is finished, and is kept on this laptop after that. Speakers and their names stay too; the summary has to be
          written again.
        </p>
      ) : (
        <TrimPanel sessionId={sessionId} startedAt={startedAt} onPlay={onPlay} onChosen={setChosenMs} />
      )}
      {engines.length > 1 && (
        <fieldset className="field">
          <legend>Who should transcribe it?</legend>
          <div className="cards">
            {engines.map((e) => (
              <label key={e.id} className={`card ${chosen?.id === e.id ? "selected" : ""} ${e.model === null ? "off" : ""}`}>
                <input type="radio" name={`engine-${sessionId}`} value={e.id} checked={chosen?.id === e.id} disabled={e.model === null} onChange={() => setPicked(e.id)} />
                <span>
                  <strong>{e.title}</strong>
                  <span className="muted small">
                    {e.model === null
                      ? e.cloud
                        ? "Add a Soniox API key in Settings to use it."
                        : "No speech model is installed."
                      : [e.cloud ? "Uploads this recording's audio to Soniox." : "Private and free.", ...estimateCopy(e, audioFor(e.id), status.recordingMs)].join(" ")}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <div className="field-row">
        <div className="field">
          <label htmlFor={`${fieldId}-lang`}>Languages</label>
          <input id={`${fieldId}-lang`} className="mono short" value={text} placeholder="auto" aria-describedby={`${fieldId}-lang-hint`} onChange={(e) => setLanguages(e.target.value)} />
          <span id={`${fieldId}-lang-hint`} className="muted small">
            Main one first, for example mk. Changing it starts over.
          </span>
        </div>
        <div className="field grow">
          <label htmlFor={`${fieldId}-names`}>Names and unusual words</label>
          <input id={`${fieldId}-names`} value={namesText} placeholder="People, places, terms" aria-invalid={tooLong} aria-describedby={`${fieldId}-names-hint`} onChange={(e) => setNames(e.target.value)} />
          <span id={`${fieldId}-names-hint`} className="muted small">
            Spelled the way you want them, with commas between.
          </span>
        </div>
      </div>
      {tooLong && (
        <p role="alert" className="notice err">
          The list is too long. Keep it under {GLOSSARY_MAX_CHARS} characters, with the words it gets wrong most.
        </p>
      )}
      {status.state === "partial" && <p className="muted small">Changed names count from here on; what is already transcribed stays.</p>}
      {startsOver && <p className="warn small">What is transcribed so far was made the other way and will be done again.</p>}
      <div className="start-row">
        <button type="submit" className="primary big" disabled={tooLong || chosen?.model === null}>
          {status.state === "partial" && !startsOver ? `Continue transcribing (${percent}%)` : again ? "Transcribe again" : chosenMs === undefined ? "Transcribe" : `Transcribe ${formatDuration(chosenMs)}`}
        </button>
        {again && status.state === "done" && (
          <button type="button" onClick={() => setAsked(false)}>
            Cancel
          </button>
        )}
        <p className="muted small">
          {elsewhere
            ? "The recording is sent to Soniox whole and deleted there when its text is back. Soniox also tells the speakers apart, which replaces speakers and names found before. The transcript is stored on this laptop only."
            : "Runs on this laptop, and can take longer than what it transcribes."}
        </p>
      </div>
    </form>
  );
}
