import type { WhisperModelId, WhisperStatus } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";

/** Install status, kept current by progress pushes from main. */
export function useWhisperStatus(): [WhisperStatus | undefined, (s: WhisperStatus) => void] {
  const [status, setStatus] = useState<WhisperStatus>();
  useEffect(() => {
    const off = window.notetaker.onWhisperStatus(setStatus);
    void window.notetaker.whisper({ type: "whisper.status" }).then((r) => {
      if (r.ok) setStatus(r.status);
    });
    return () => off();
  }, []);
  return [status, setStatus];
}

const mb = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

/** Pick a model: switch to an installed one, or download it (plus
 *  whisper-server on Windows). A switch applies from the next session. */
export function WhisperPanel({ status, onStatus }: { status: WhisperStatus; onStatus: (s: WhisperStatus) => void }) {
  const [model, setModel] = useState<WhisperModelId>(status.options.find((o) => o.selected)?.id ?? "base");
  const [message, setMessage] = useState<string>();
  const { installing } = status;

  async function send(command: object) {
    setMessage(undefined);
    const r = await window.notetaker.whisper(command);
    if (r.ok) onStatus(r.status);
    else setMessage(errorCopy(r.code));
  }

  if (!status.serverInstalled && !status.canDownloadServer) {
    return <p className="muted">{errorCopy("WHISPER_UNSUPPORTED_PLATFORM")} See apps/desktop/README.md.</p>;
  }
  const choice = status.options.find((o) => o.id === model);
  const total = installing?.totalBytes ?? 0;
  const pct = installing && total > 0 ? Math.floor((installing.receivedBytes / total) * 100) : 0;

  return (
    <div className="whisper-panel stack">
      <fieldset className="field" disabled={installing !== undefined}>
        <legend>Speech recognition model</legend>
        <div className="cards stack">
          {status.options.map((o) => (
            <label key={o.id} className={`card ${model === o.id ? "selected" : ""}`}>
              <input type="radio" name="whisper-model" value={o.id} checked={model === o.id} onChange={() => setModel(o.id)} />
              <span>
                <strong>
                  {o.label}, {mb(o.sizeBytes)}
                </strong>
              </span>
              {o.selected ? <span className="badge ok">In use</span> : o.installed ? <span className="badge">Downloaded</span> : null}
            </label>
          ))}
        </div>
      </fieldset>
      {installing ? (
        <div className="stack working">
          <strong>{installing.phase === "binary" ? "Whisper program" : (choice?.label ?? "Model")}</strong>
          <div className="progress-row">
            <progress max={100} value={pct} aria-label="Download progress" />
            <span className="percent">{pct}%</span>
          </div>
          <p className="muted small">
            {Math.round(installing.receivedBytes / 1_000_000)} of {mb(total)}. If it stops, it continues from there.
          </p>
          <button onClick={() => void send({ type: "whisper.cancel" })}>Cancel</button>
        </div>
      ) : choice?.installed ? (
        <button className="primary start" disabled={choice.selected || status.overridden} onClick={() => void send({ type: "whisper.select", model })}>
          {choice.selected ? "In use" : "Use this model"}
        </button>
      ) : (
        <button className="primary start" onClick={() => void send({ type: "whisper.install", model })}>
          {status.serverInstalled ? "Download and use" : "Download Whisper"}
          {choice ? ` (${mb(choice.sizeBytes + (status.serverInstalled ? 0 : 9_000_000))})` : ""}
        </button>
      )}
      {status.overridden && <p className="muted small">NOTETAKER_WHISPER_MODEL is set, so that model file is used instead.</p>}
      {status.ready && !status.overridden && <p className="muted small">A new model is used from the next session on.</p>}
      {status.lastError && <p role="alert" className="notice err">{errorCopy(status.lastError)}</p>}
      {message && <p role="alert" className="notice err">{message}</p>}
      <p className="muted small">Downloads come from the official whisper.cpp release and model files and are checked before use. A stopped download continues where it left off.</p>
    </div>
  );
}
