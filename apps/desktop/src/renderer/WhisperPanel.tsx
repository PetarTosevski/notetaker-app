import type { WhisperStatus } from "@notetaker/protocol";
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

/** Pick a model and download it (plus whisper-server on Windows). */
export function WhisperPanel({ status, onStatus }: { status: WhisperStatus; onStatus: (s: WhisperStatus) => void }) {
  const firstMissing = status.options.find((o) => !o.installed)?.id ?? "base";
  const [model, setModel] = useState(status.models.length === 0 ? "base" : firstMissing);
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
    <div className="whisper-panel">
      <fieldset disabled={installing !== undefined}>
        <legend>Speech recognition model</legend>
        {status.options.map((o) => (
          <label key={o.id} className="option">
            <input type="radio" name="whisper-model" value={o.id} checked={model === o.id} onChange={() => setModel(o.id)} />
            <span>
              {o.label} <span className="muted">({mb(o.sizeBytes)}{o.installed ? ", installed" : ""})</span>
            </span>
          </label>
        ))}
      </fieldset>
      {installing ? (
        <div className="progress-row">
          <progress max={100} value={pct} aria-label="Download progress" />
          <span className="muted">
            {installing.phase === "binary" ? "Whisper program" : "Model"} {mb(installing.receivedBytes)} / {mb(total)}
          </span>
          <button onClick={() => void send({ type: "whisper.cancel" })}>Cancel</button>
        </div>
      ) : (
        <button className="primary" disabled={choice?.installed} onClick={() => void send({ type: "whisper.install", model })}>
          {status.serverInstalled ? "Download model" : "Download Whisper"}
          {choice && !choice.installed ? ` (${mb(choice.sizeBytes + (status.serverInstalled ? 0 : 9_000_000))})` : ""}
        </button>
      )}
      {status.lastError && <p role="alert">{errorCopy(status.lastError)}</p>}
      {message && <p role="alert">{message}</p>}
      <p className="muted small">Downloads come from the official whisper.cpp release and model files and are checked before use. A stopped download continues where it left off.</p>
    </div>
  );
}
