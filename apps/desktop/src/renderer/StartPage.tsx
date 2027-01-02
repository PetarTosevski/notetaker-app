import type { Session, SettingsView } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { listMicrophones, onMicrophonesChanged, type Microphone } from "./audio/mic.js";
import { ImportPanel } from "./ImportPanel.js";
import { findMicrophone } from "./microphones.js";
import { Skeleton } from "./icons.js";
import { keysFor } from "../shared/shortcuts.js";
import { durationMs, formatDuration, listSessions } from "./sessions.js";

export interface StartForm {
  title: string;
  profile: string;
  callAudio: boolean;
  /** Transcribe while recording. */
  liveTranscript: boolean;
  /** With what, when it does: "local" or "soniox". */
  liveEngine: string;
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
  onOpenSettings: () => void;
  /** Settings changed here (the microphone). */
  onSettings: (settings: SettingsView) => void;
}

const PROFILE_HINTS: Record<string, string> = {
  meeting: "Decisions, action items, open questions.",
  "ttrpg-session": "Scenes, NPCs, loot, combat, plot threads, quotes.",
};

/** What can happen to the speech while it is recorded. */
const WAYS = [
  { id: "none", title: "Only record", hint: "Make the transcript afterwards, on this laptop or with Soniox.", missing: "", price: "Free" },
  {
    id: "local",
    title: "Live transcript on this laptop",
    hint: "Words appear while people talk. Weak for Macedonian, and heavy on the battery.",
    missing: "Needs a speech model. Download one in Settings.",
    price: "Free",
  },
  {
    id: "soniox",
    title: "Live transcript with Soniox",
    hint: "Sends the audio to Soniox as you speak. If the connection drops, the recording goes on.",
    missing: "Needs a Soniox key. Add it in Settings.",
    price: "About $0.12 per hour",
  },
];

/** The new-session form, with where the data goes beside it. */
export function StartPage({ form, onChange, onStart, busy, settings, whisperReady, onOpenSession, onShowHistory, onOpenSettings, onSettings }: Props) {
  const [recent, setRecent] = useState<Session[]>();
  /** Connected microphones, read again when one is plugged in or taken out. */
  const [mics, setMics] = useState<Microphone[]>([]);
  useEffect(() => {
    let shown = true;
    const read = () =>
      void listMicrophones().then(
        (list) => shown && setMics(list),
        () => shown && setMics([]),
      );
    read();
    const off = onMicrophonesChanged(read);
    return () => {
      shown = false;
      off();
    };
  }, []);
  const chosenMic = settings?.microphone ?? null;
  const connectedMic = chosenMic ? findMicrophone(mics, chosenMic) : undefined;
  async function chooseMic(deviceId: string) {
    const microphone = mics.find((m) => m.deviceId === deviceId) ?? null;
    const r = await window.notetaker.settings({ type: "settings.setMicrophone", microphone });
    if (r.ok) onSettings(r.settings);
  }
  const sonioxReady = settings?.sonioxKeySet ?? false;
  const chosen = !form.liveTranscript ? "none" : form.liveEngine === "soniox" ? "soniox" : "local";
  const toSoniox = chosen === "soniox";
  useEffect(() => {
    void listSessions(3).then((r) => setRecent("sessions" in r ? r.sessions : []));
  }, []);

  const set = (patch: Partial<StartForm>) => onChange({ ...form, ...patch });
  const profiles = settings?.profiles ?? [{ id: "meeting", title: "Meeting" }];
  // An app that needs a connection code is offered only once it is connected (Settings).
  const apps = (settings?.integrations ?? []).filter((a) => !a.connectable || a.connectedTo !== null);
  const sharedTitles = apps.filter((a) => form.shareWith.includes(a.id)).map((a) => a.title);

  // Where each kind of data goes, said before anything is recorded.
  const where: { what: string; who: string; away: boolean; note?: string }[] = [
    { what: "Audio", who: "This laptop", away: false, note: "The recording is saved here." },
    !form.liveTranscript
      ? { what: "Transcript", who: "Later", away: false, note: "You choose how after you stop." }
      : toSoniox
        ? { what: "Live words", who: "Soniox", away: true, note: "Gets the audio as you speak." }
        : { what: "Live words", who: "This laptop", away: false, note: "Nothing is uploaded." },
    !form.liveTranscript
      ? { what: "Notes", who: "Later", away: false, note: "Written once there is a transcript." }
      : settings?.claudeKeySet
        ? { what: "Notes", who: "Claude", away: true, note: "Gets the transcript text, with your API key." }
        : { what: "Notes", who: "Off", away: false, note: "Add an Anthropic key in Settings." },
    sharedTitles.length > 0
      ? { what: "Other apps", who: sharedTitles.join(", "), away: true, note: "Gets the transcript, notes and summary. Never the audio." }
      : { what: "Other apps", who: "None", away: false },
  ];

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
          {settings?.sessionsFolder?.problem && (
            <p role="alert" className="notice warn">
              Notetaker can't write to your sessions folder, <span className="path">{settings.sessionsFolder.problem.folder}</span>. This session will be kept in the app's own folder instead.{" "}
              <button type="button" className="link" onClick={onOpenSettings}>
                Open Settings
              </button>
            </p>
          )}

          <div className="field">
            <label htmlFor="title">Session title</label>
            <input id="title" className="title" value={form.title} placeholder="Untitled session" onChange={(e) => set({ title: e.target.value })} />
          </div>

          <fieldset className="field">
            <legend>What are you recording?</legend>
            <div className="cards">
              {profiles.map((p) => (
                <label key={p.id} className={`card ${form.profile === p.id ? "selected" : ""}`}>
                  <input type="radio" name="profile" checked={form.profile === p.id} onChange={() => set({ profile: p.id })} />
                  <span>
                    <strong className={p.id === "ttrpg-session" ? "story" : undefined}>{p.title}</strong>
                    {PROFILE_HINTS[p.id] && <span className="muted small">{PROFILE_HINTS[p.id]}</span>}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="field">
            <legend>While recording</legend>
            <div className="cards stack">
              {WAYS.map((way) => {
                const off = way.id === "local" ? !whisperReady : way.id === "soniox" ? !sonioxReady : false;
                return (
                  <label key={way.id} className={`card ${chosen === way.id ? "selected" : ""} ${off ? "off" : ""}`}>
                    <input type="radio" name="live" value={way.id} checked={chosen === way.id} disabled={off} onChange={() => set(way.id === "none" ? { liveTranscript: false } : { liveTranscript: true, liveEngine: way.id })} />
                    <span>
                      <strong>{way.title}</strong>
                      <span className="muted small">{off ? way.missing : way.hint}</span>
                    </span>
                    <span className="price">{way.price}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <div className="field">
            <label htmlFor="mic">Microphone</label>
            <select id="mic" value={connectedMic?.deviceId ?? chosenMic?.deviceId ?? ""} disabled={settings === undefined} aria-describedby="mic-hint" onChange={(e) => void chooseMic(e.target.value)}>
              <option value="">The computer's default</option>
              {mics.map((m) => (
                <option key={m.deviceId} value={m.deviceId}>
                  {m.label}
                </option>
              ))}
              {chosenMic && !connectedMic && <option value={chosenMic.deviceId}>{chosenMic.label || "Chosen microphone"} (not connected)</option>}
            </select>
            {chosenMic && !connectedMic ? (
              <span id="mic-hint" className="warn small">
                {chosenMic.label || "This microphone"} isn't connected. If it still isn't when you start, the computer's default microphone records.
              </span>
            ) : (
              <span id="mic-hint" className="muted small">
                Used for every recording until you choose another.
              </span>
            )}
          </div>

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
                <span className="muted small">Also record what this computer plays, for the other side of a video call. Use headphones, or the mic hears the call twice.</span>
              </span>
            </div>
          )}

          <div className="field">
            <label htmlFor="langs">Languages</label>
            <input id="langs" className="mono short" value={form.languages} placeholder="auto" aria-describedby="langs-hint" onChange={(e) => set({ languages: e.target.value })} />
            <span id="langs-hint" className="muted small">
              Main language first, as codes: for example mk, en. Leave empty to detect it.
            </span>
          </div>

          <fieldset className="field">
            <legend>Who gets this session?</legend>
            <div className="cards">
              <label className={`card ${form.shareWith.length === 0 ? "selected" : ""}`}>
                <input type="radio" name="share" checked={form.shareWith.length === 0} onChange={() => set({ shareWith: [] })} />
                <span>
                  <strong>Only me</strong>
                  <span className="muted small">You can still send it later.</span>
                </span>
              </label>
              {apps.map((a) => (
                <label key={a.id} className={`card ${form.shareWith.includes(a.id) ? "selected" : ""}`}>
                  <input type="radio" name="share" checked={form.shareWith.includes(a.id)} onChange={() => set({ shareWith: [a.id] })} />
                  <span>
                    <strong className="send">Send to {a.title}</strong>
                    <span className="muted small">
                      {a.connectedTo && `${a.connectedTo.name}. `}Transcript, notes and summary. Never the audio.
                    </span>
                  </span>
                </label>
              ))}
            </div>
            {apps.length === 0 && <span className="muted small">No apps are connected. Connect one in Settings to send sessions to it.</span>}
          </fieldset>

          <div className="start-row">
            <button type="submit" className="record big" disabled={busy} aria-keyshortcuts="Control+Shift+R">
              <span className="dot" aria-hidden />
              Start recording
            </button>
            <span className="muted">
              The mic turns on when you press this, and a red bar stays visible while it is on. <kbd>{keysFor("start")}</kbd>
            </span>
          </div>
        </form>

        <aside className="side start">
          <section className="panel where">
            <h2>Where this session goes</h2>
            <dl>
              {where.map((row) => (
                <div key={row.what} style={{ display: "contents" }}>
                  <dt>{row.what}</dt>
                  <dd>
                    <strong className={row.away ? "send" : undefined}>{row.who}</strong>
                    {row.note}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
          <ImportPanel title={form.title} profile={form.profile} languages={form.languages} onImported={onOpenSession} />
          {settings === undefined || recent === undefined ? (
            <section className="panel stack" aria-busy>
              <Skeleton lines={5} />
              <p role="status" className="muted small">
                {settings === undefined ? "Reading your settings. You can already press Start." : "Reading your sessions."}
              </p>
            </section>
          ) : recent.length === 0 ? (
            <section className="panel first-run" aria-labelledby="first-run">
              <h2 id="first-run">Record your first session</h2>
              <p className="muted">You can record right away. For a live transcript, notes and summaries, add your keys when you want them.</p>
              {[
                { name: "Soniox", use: "For transcripts", set: settings.sonioxKeySet },
                { name: "Anthropic", use: "For notes and summaries", set: settings.claudeKeySet },
              ].map((k) => (
                <div key={k.name} className="set-row">
                  <div className="grow">
                    <strong>{k.name} key</strong>
                    <p className="muted small">{k.use}</p>
                  </div>
                  {k.set ? (
                    <span className="badge ok">Key saved</span>
                  ) : (
                    <button type="button" aria-label={`Add a ${k.name} key`} onClick={onOpenSettings}>
                      Add
                    </button>
                  )}
                </div>
              ))}
            </section>
          ) : (
            <section className="panel">
              <h2>Recent</h2>
              <ul className="recent">
                {recent.map((s) => {
                  const ms = durationMs(s);
                  return (
                    <li key={s.id}>
                      <button type="button" onClick={() => onOpenSession(s.id)}>
                        <span className={s.profile === "ttrpg-session" ? "story" : undefined}>{s.title || "Untitled session"}</span>
                        <span className="muted small">
                          {new Date(s.startedAt ?? s.createdAt).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}
                          {ms !== undefined && `, ${formatDuration(ms)}`}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
              <button type="button" className="link" onClick={onShowHistory}>
                All sessions
              </button>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
