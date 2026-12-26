import { useState } from "react";
import { errorCopy } from "./errors.js";

interface Props {
  sessionId: string;
  /** Apps that got the session while it was live. */
  sentLive: readonly string[];
  /** Connected apps. */
  targets: readonly { id: string; title: string; connectedTo: { name: string } | null }[];
  hasTranscript: boolean;
  hasSummary: boolean;
  /** Speakers were found, but nobody has a name yet. */
  unnamed: boolean;
}

/** Sends a finished session to a connected app, only when asked. */
export function SharePanel({ sessionId, sentLive, targets, hasTranscript, hasSummary, unnamed }: Props) {
  const [sent, setSent] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function send(id: string, title: string) {
    setError(undefined);
    setBusy(true);
    const r = await window.notetaker.share({ type: "share.send", sessionId, integrationId: id });
    setBusy(false);
    if (r.ok) setSent(title);
    else setError(errorCopy(r.code));
  }

  return (
    <section className="panel">
      <h2>Share</h2>
      {sentLive.length > 0 && <p className="muted small">Went to {sentLive.join(", ")} while it was recorded.</p>}
      {targets.length === 0 ? (
        <p className="muted small">No app is connected. Connect one in Settings to send transcripts and summaries.</p>
      ) : !hasTranscript ? (
        <p className="muted small">Once there is a transcript, you can send it to {targets.map((t) => t.title).join(", ")}.</p>
      ) : (
        <div className="transcription">
          {targets.map((t) => (
            <button key={t.id} disabled={busy} onClick={() => void send(t.id, t.title)}>
              Send to {t.title}
              {t.connectedTo && ` · ${t.connectedTo.name}`}
            </button>
          ))}
          <p className="muted small">
            Sends the transcript{hasSummary ? " and the summary" : " (no summary yet)"}, with the speakers' names, over the internet. Never the audio.
            {unnamed && " Name the speakers first: lines that were sent keep the names they had."}
          </p>
        </div>
      )}
      {sent && <p role="status" className="small">On its way to {sent}. Settings shows whether it arrived.</p>}
      {error && <p role="alert" className="warn small">{error}</p>}
    </section>
  );
}
