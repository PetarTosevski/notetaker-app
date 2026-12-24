import type { Session, SettingsView } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { ImportPanel } from "./ImportPanel.js";
import { keysFor } from "../shared/shortcuts.js";
import { durationMs, formatDuration, listSessions } from "./sessions.js";

export interface StartForm {
  title: string;
  profile: string;
  callAudio: boolean;
  /** Transcribe while recording (the older path, English-leaning). */
  liveTranscript: boolean;
  languages: string;
  /** Integration ids; empty = private. */
  shareWith: string[];
}

interface Props {
  form: StartForm;
  onChange: (form: StartForm) => void;
  onStart: () => void;
  busy: boolean;
  settings: SettingsView | undefined;
  /** A speech model is installed. */
  whisperReady: boolean;
  onOpenSession: (id: string) => void;
  onShowHistory: () => void;
}

const PROFILE_HINTS: Record<string, string> = {
  meeting: "Decisions, action items, open questions.",
  "ttrpg-session": "Scenes, NPCs, loot, combat, plot threads, quotes.",
};

/** The new-session form, with where the data goes beside it. */
export function StartPage({ form, onChange, onStart, busy, settings, whisperReady, onOpenSession, onShowHistory }: Props) {
  const [recent, setRecent] = useState<Session[]>();
  useEffect(() => {
    void listSessions(3).then((r) => setRecent("sessions" in r ? r.sessions : []));
  }, []);

  const set = (patch: Partial<StartForm>) => onChange({ ...form, ...patch });
  const profiles = settings?.profiles ?? [{ id: "meeting", title: "Meeting" }];
  // An app that needs a connection code is offered only once it is connected (Settings).
  const apps = (settings?.integrations ?? []).filter((a) => !a.connectable || a.connectedTo !== null);
  const sharedTitles = apps.filter((a) => form.shareWith.includes(a.id)).map((a) => a.title);

  return (
    <div className="page">
      <div className="page-grid">
        <form
          className="start-form"
          aria-labelledby="start-title"
          onSubmit={(e) => {
            e.preventDefault();
            onStart();
          }}
        >
          <h1 id="start-title">New session</h1>

          <div className="field">
            <label htmlFor="title">Session title</label>
            <input id="title" value={form.title} placeholder="Untitled session" onChange={(e) => set({ title: e.target.value })} />
          </div>

          <fieldset className="field">
            <legend>Notes profile</legend>
            <div className="cards">
              {profiles.map((p) => (
                <label key={p.id} className={`card ${form.profile === p.id ? "selected" : ""}`}>
                  <input type="radio" name="profile" checked={form.profile === p.id} onChange={() => set({ profile: p.id })} />
                  <span>
                    <strong>{p.title}</strong>
                    {PROFILE_HINTS[p.id] && <span className="muted small">{PROFILE_HINTS[p.id]}</span>}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          {settings?.systemAudio && (
            <div className="switch-row">
              <button
                type="button"
                role="switch"
                aria-checked={form.callAudio}
                aria-labelledby="call-label"
                className="switch"
                onClick={() => set({ callAudio: !form.callAudio })}
              >
                <span />
              </button>
              <span>
                <strong id="call-label">Call audio</strong>
                <span className="muted">Also capture what this computer plays, so the other side of a video call is recorded.</span>
                <span className="call-hint">Use headphones, or the mic hears the call twice.</span>
              </span>
            </div>
          )}

          <div className="switch-row">
            <button
              type="button"
              role="switch"
              aria-checked={form.liveTranscript}
              aria-labelledby="live-label"
              className="switch"
              disabled={!whisperReady && !form.liveTranscript}
              onClick={() => set({ liveTranscript: !form.liveTranscript })}
            >
              <span />
            </button>
            <span>
              <strong id="live-label">Live transcript</strong>
              <span className="muted">
                {whisperReady
                  ? "Also turn speech into text while recording. Weak for Macedonian, and heavy on the battery."
                  : "Needs a speech model: download one in Settings. Recording works without it."}
              </span>
            </span>
          </div>

          <div className="field">
            <label htmlFor="langs">Language</label>
            <input id="langs" className="mono" value={form.languages} placeholder="auto" aria-describedby="langs-hint" onChange={(e) => set({ languages: e.target.value })} />
            <span id="langs-hint" className="muted small">
              Leave empty to detect it, or list language codes, for example mk, en.
            </span>
          </div>

          <fieldset className="field">
            <legend>Share this session</legend>
            <div className="cards">
              <label className={`card ${form.shareWith.length === 0 ? "selected" : ""}`}>
                <input type="radio" name="share" checked={form.shareWith.length === 0} onChange={() => set({ shareWith: [] })} />
                <span>
                  <strong>Keep private</strong>
                  <span className="muted small">Notes and summary stay in Notetaker.</span>
                </span>
              </label>
              {apps.map((a) => (
                <label key={a.id} className={`card ${form.shareWith.includes(a.id) ? "selected" : ""}`}>
                  <input type="radio" name="share" checked={form.shareWith.includes(a.id)} onChange={() => set({ shareWith: [a.id] })} />
                  <span>
                    <strong className="send">Send to {a.title}</strong>
                    <span className="muted small">
                      {a.connectedTo && `${a.connectedTo.name}. `}Transcript, live notes and the summary, never audio.
                    </span>
                  </span>
                </label>
              ))}
            </div>
            <span className="muted small">
              {apps.length === 0 ? "No apps are connected, so this session stays on this laptop." : "Nothing is sent anywhere unless you choose an app here."}
            </span>
          </fieldset>

          <div className="start-row">
            <button type="submit" className="record big" disabled={busy} aria-keyshortcuts="Control+Shift+R">
              Start recording <kbd>{keysFor("start")}</kbd>
            </button>
            <span className="muted">The mic turns on when you press Start, and the red bar stays visible while it is on.</span>
          </div>
        </form>

        <aside className="side">
          <section className="panel">
            <h2>Private by default</h2>
            <ul className="facts">
              <li>
                <strong>Audio stays on this laptop.</strong> The recording is saved in Notetaker's data folder.
              </li>
              <li>{!form.liveTranscript
                  ? "Only the audio is saved for now; transcripts and summaries of recordings come later."
                  : settings?.claudeKeySet
                    ? "Transcript text goes to Claude to write the notes and the summary."
                    : "Notes are off until you add a Claude API key in Settings."}</li>
              <li className={sharedTitles.length > 0 ? "send" : ""}>
                {sharedTitles.length > 0 ? `${sharedTitles.join(", ")} receives this session's notes and summary.` : "No app receives this session."}
              </li>
            </ul>
          </section>
          <ImportPanel title={form.title} profile={form.profile} languages={form.languages} onImported={onOpenSession} />
          <section className="panel">
            <div className="panel-head">
              <h2>Recent sessions</h2>
              <button type="button" className="link" onClick={onShowHistory}>
                All history
              </button>
            </div>
            {recent === undefined ? (
              <p className="muted small">Loading…</p>
            ) : recent.length === 0 ? (
              <p className="muted small">No sessions yet.</p>
            ) : (
              <ul className="recent">
                {recent.map((s) => {
                  const ms = durationMs(s);
                  return (
                    <li key={s.id}>
                      <button type="button" onClick={() => onOpenSession(s.id)}>
                        <span>{s.title || "Untitled session"}</span>
                        <span className="muted small">
                          {new Date(s.startedAt ?? s.createdAt).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}
                          {ms !== undefined && ` · ${formatDuration(ms)}`}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
