import type { SentChange, SentView } from "@notetaker/protocol";
import { useEffect, useState } from "react";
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
  /** Changes whenever the session reads differently (title, names,
   *  transcript, summary), so what was sent is compared again. */
  version?: string;
}

/** While something is on its way, look again this often. */
const LOOK_AGAIN_MS = 3_000;
const WHEN = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

const OLD: Record<SentChange, string> = {
  title: "the old title",
  names: "the old speaker names",
  transcript: "the earlier transcript",
  summary: "the earlier summary",
};

/** "the old title and the old speaker names" */
export function stillHas(changed: readonly SentChange[]): string {
  const parts = changed.map((c) => OLD[c]);
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}`;
}

/** Sends a finished session to a connected app, only when asked, and says
 *  what each app was sent and whether it still reads the same here. */
export function SharePanel({ sessionId, sentLive, targets, hasTranscript, hasSummary, unnamed, version = "" }: Props) {
  const [sent, setSent] = useState<SentView[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const waiting = sent.some((s) => s.state === "sending");

  useEffect(() => {
    let live = true;
    const look = async () => {
      const r = await window.notetaker.share({ type: "share.status", sessionId });
      if (live && r.ok) setSent(r.sent);
    };
    void look();
    const timer = waiting ? setInterval(() => void look(), LOOK_AGAIN_MS) : undefined;
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [sessionId, version, waiting]);

  async function send(id: string) {
    setError(undefined);
    setBusy(true);
    const r = await window.notetaker.share({ type: "share.send", sessionId, integrationId: id });
    setBusy(false);
    if (r.ok) setSent(r.sent);
    else setError(errorCopy(r.code));
  }

  const title = (id: string) => targets.find((t) => t.id === id)?.title ?? id;
  const connected = (id: string) => targets.some((t) => t.id === id);
  return (
    <section className="panel stack" aria-labelledby="send-h">
      <h2 id="send-h">{sent.length > 0 ? `Sent to ${sent.map((s) => title(s.integrationId)).join(", ")}` : "Send to an app"}</h2>
      {sentLive.length > 0 && <p className="muted">Went to {sentLive.join(", ")} while it was recorded.</p>}
      {sent.map((s) => (
        <div key={s.integrationId} className="stack">
          <p role="status" className={s.state === "failed" ? "notice err" : "muted"}>
            {s.state === "arrived"
              ? `${title(s.integrationId)} has it as “${s.title}”, sent ${WHEN.format(s.sentAt)}.`
              : s.state === "sending"
                ? `On its way to ${title(s.integrationId)} as “${s.title}”, sent ${WHEN.format(s.sentAt)}.`
                : `What was sent to ${title(s.integrationId)} on ${WHEN.format(s.sentAt)} did not arrive. Settings says why; you can send it again.`}
          </p>
          {s.state !== "failed" && s.changed.length > 0 && (
            <div className="notice warn row">
              <p className="grow">
                {title(s.integrationId)} still has {stillHas(s.changed)}. It changed here after it was sent.
              </p>
              {connected(s.integrationId) && hasTranscript && (
                <button disabled={busy} onClick={() => void send(s.integrationId)}>
                  Send again
                </button>
              )}
            </div>
          )}
        </div>
      ))}
      {targets.length === 0 ? (
        <p className="muted">No app is connected. Connect one in Settings to send transcripts and summaries.</p>
      ) : !hasTranscript ? (
        <p className="muted">Once there is a transcript, you can send it to {targets.map((t) => t.title).join(", ")}.</p>
      ) : (
        <>
          <div className="buttons">
            {targets.map((t) => (
              <button key={t.id} className="to-app" disabled={busy} onClick={() => void send(t.id)}>
                {sent.some((s) => s.integrationId === t.id) ? "Send again to" : "Send to"} {t.title}
                {t.connectedTo && ` · ${t.connectedTo.name}`}
              </button>
            ))}
          </div>
          <p className="muted small">
            Sends the transcript{hasSummary ? " and the summary" : " (no summary yet)"}, with the speakers' names, over the internet. Never the audio.
            {unnamed && " Name the speakers first: lines that were sent keep the names they had."}
            {sent.length > 0 && " Sending again replaces what the app has of this session."}
          </p>
        </>
      )}
      {error && <p role="alert" className="notice err">{error}</p>}
    </section>
  );
}
