import { systemClock, type NotetakerErrorCode } from "@notetaker/core";
import type { SettingsView } from "@notetaker/protocol";
import { useEffect, useReducer, useRef, useState } from "react";
import { HistoryDialog } from "./HistoryDialog.js";
import { NotesPanel } from "./NotesPanel.js";
import { SettingsDialog } from "./SettingsDialog.js";
import { useWhisperStatus, WhisperPanel } from "./WhisperPanel.js";
import { errorCopy, micErrorCode } from "./errors.js";
import { startMic, startSystemAudio, CAPTURE_RATE, type MicCapture } from "./audio/mic.js";
import { channelLabel, elapsedMs, FOLLOWING, isAtEnd, newLinesSince, onScrolled, type Follow } from "./live-view.js";
import { formatOffset, initialTranscript, parseLanguages, reduceTranscript } from "./transcript-state.js";

type LocalError = { code: NotetakerErrorCode; fatal: boolean } | undefined;

export function App() {
  const [state, dispatch] = useReducer(reduceTranscript, initialTranscript);
  const [title, setTitle] = useState("");
  const [languages, setLanguages] = useState("");
  const [profile, setProfile] = useState("meeting");
  const [callAudio, setCallAudio] = useState(false);
  const [settings, setSettings] = useState<SettingsView>();
  const [showSettings, setShowSettings] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [whisper, setWhisper] = useWhisperStatus();
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<LocalError>();
  /** Open captures: the mic, plus call audio when the session records it. */
  const mic = useRef<MicCapture | undefined>(undefined);
  const transcript = useRef<HTMLElement>(null);
  const [follow, setFollow] = useState<Follow>(FOLLOWING);
  const [tab, setTab] = useState<"transcript" | "notes">("transcript");
  const [now, setNow] = useState(() => systemClock.now());

  useEffect(() => {
    const off = window.notetaker.onEvent(dispatch);
    return () => off();
  }, []);
  useEffect(() => {
    void window.notetaker.settings({ type: "settings.get" }).then((r) => {
      if (r.ok) setSettings(r.settings);
    });
  }, []);
  // New lines keep the view at the end, unless the reader scrolled up.
  useEffect(() => {
    const el = transcript.current;
    if (el && follow.following) el.scrollTop = el.scrollHeight;
  }, [state.segments.length, state.partials, follow.following]);
  // A new or reopened session starts at the end.
  useEffect(() => setFollow(FOLLOWING), [state.session?.id]);

  // Stop the mic whenever the session stops listening (ended or failed).
  const live = state.status === "recording" || state.status === "paused";
  useEffect(() => {
    if (!live && mic.current) {
      const m = mic.current;
      mic.current = undefined;
      void m.stop();
    }
  }, [live]);

  const sessionId = state.session?.id;

  // The elapsed clock ticks while the session runs.
  useEffect(() => {
    if (!live) return;
    setNow(systemClock.now());
    const timer = setInterval(() => setNow(systemClock.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);

  function jumpToLive() {
    setFollow(FOLLOWING);
    const el = transcript.current;
    if (el) el.scrollTop = el.scrollHeight;
  }

  // A session started here or through the local API: open the mic for it.
  const micStarting = useRef(false);
  const liveRef = useRef(live);
  liveRef.current = live;
  useEffect(() => {
    if (!live || mic.current || micStarting.current || !sessionId) return;
    micStarting.current = true;
    const wantsSystem = state.session?.channels.includes("system") ?? false;
    void openCaptures(sessionId, wantsSystem).finally(() => {
      micStarting.current = false;
    });
    // Opening depends only on the session; its channels don't change.
  }, [live, sessionId]);

  /** The mic is required; call audio is best effort (the session goes on
   *  with the mic alone if it can't be captured). */
  async function openCaptures(id: string, wantsSystem: boolean) {
    let micCapture: MicCapture;
    try {
      micCapture = await startMic(
        (samples) => window.notetaker.pushAudio({ channel: "mic", sampleRate: CAPTURE_RATE, samples }),
        settings?.micProcessing ?? true,
      );
    } catch (e) {
      console.warn("microphone failed to start", e);
      setLocalError({ code: micErrorCode(e), fatal: true });
      await window.notetaker.command({ type: "session.stop", sessionId: id });
      return;
    }
    let system: MicCapture | undefined;
    if (wantsSystem) {
      try {
        system = await startSystemAudio((samples) => window.notetaker.pushAudio({ channel: "system", sampleRate: CAPTURE_RATE, samples }));
      } catch (e) {
        console.warn("system audio failed to start", e);
        setLocalError({ code: "SYSTEM_AUDIO_FAILED", fatal: false });
      }
    }
    const both: MicCapture = {
      stop: async () => {
        await Promise.all([micCapture.stop(), system?.stop()]);
      },
    };
    // The session may have ended while the devices were opening.
    if (liveRef.current) mic.current = both;
    else void both.stop();
  }

  async function start() {
    setBusy(true);
    setLocalError(undefined);
    try {
      const result = await window.notetaker.command({
        type: "session.start",
        title: title.trim() || "Untitled session",
        channels: callAudio ? ["mic", "system"] : ["mic"],
        profile,
        languages: parseLanguages(languages),
      });
      // The mic starts when the session does (below), however it was started.
      if (!result.ok) setLocalError({ code: result.code, fatal: true });
    } finally {
      setBusy(false);
    }
  }

  async function retrySummary() {
    if (!sessionId) return;
    setLocalError(undefined);
    const result = await window.notetaker.command({ type: "summary.retry", sessionId });
    if (!result.ok) setLocalError({ code: result.code, fatal: false });
  }

  async function send(type: "session.pause" | "session.resume" | "session.stop") {
    if (!sessionId) return;
    setBusy(true);
    try {
      if (type === "session.stop" && mic.current) {
        const m = mic.current;
        mic.current = undefined;
        await m.stop(); // flush the last audio before the engine flushes
      }
      const result = await window.notetaker.command({ type, sessionId });
      if (!result.ok) setLocalError({ code: result.code, fatal: false });
    } finally {
      setBusy(false);
    }
  }

  const error = localError ?? state.error;
  const partials = Object.values(state.partials);
  const ended = state.status === "done" || state.status === "failed";
  const canRetry = ended && !state.summary && state.error?.code === "SUMMARY_FAILED";
  const session = state.session;
  const open = session !== undefined;
  const elapsed = elapsedMs(session, now);
  const callLost = localError?.code === "SYSTEM_AUDIO_FAILED";
  const newLines = newLinesSince(follow, state.segments.length);
  const story = session?.profile === "ttrpg-session";
  const profileTitle = settings?.profiles.find((p) => p.id === session?.profile)?.title ?? session?.profile;
  const pill =
    state.status === "recording"
      ? { className: "", label: "Recording" }
      : state.status === "paused"
        ? { className: "paused", label: "Paused" }
        : state.status === "finalizing"
          ? { className: "idle", label: "Finishing…" }
          : state.status === "failed"
            ? { className: "idle", label: "Stopped" }
            : { className: "idle", label: "Done" };

  return (
    <div className="app">
      <header className="appbar">
        <span className="brand">
          <span className="brand-mark" aria-hidden />
          Notetaker
        </span>
        {open && (
          <>
            <span className={`session-title ${story ? "story" : ""}`}>{session.title}</span>
            {profileTitle && <span className={`badge ${story ? "gold" : ""}`}>{profileTitle}</span>}
          </>
        )}
        <span className="spacer" />
        {!live && state.status !== "finalizing" && <button onClick={() => setShowHistory(true)}>History</button>}
        <button onClick={() => setShowSettings(true)}>Settings</button>
      </header>

      {!live && state.status !== "finalizing" && (
        <form
          className="start"
          aria-label="New session"
          onSubmit={(e) => {
            e.preventDefault();
            void start();
          }}
        >
          <input aria-label="Session title" placeholder="Session title" value={title} onChange={(e) => setTitle(e.target.value)} />
          <select aria-label="Notes profile" value={profile} onChange={(e) => setProfile(e.target.value)}>
            {(settings?.profiles ?? [{ id: "meeting", title: "Meeting" }]).map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
          {settings?.systemAudio && (
            <label className="check" title="Also transcribe what the computer plays: the other side of a video call. Use headphones so voices aren't picked up twice.">
              <input type="checkbox" checked={callAudio} onChange={(e) => setCallAudio(e.target.checked)} /> Call audio
            </label>
          )}
          <input
            aria-label="Languages"
            className="langs"
            placeholder="Languages: auto, or e.g. mk, en"
            value={languages}
            onChange={(e) => setLanguages(e.target.value)}
          />
          <button type="submit" className="record" disabled={busy}>
            Start listening
          </button>
        </form>
      )}

      {open && (
        <div className="statusbar">
          <span className={`rec-pill ${pill.className}`} role="status">
            <span className="dot" aria-hidden />
            {pill.label}
          </span>
          {elapsed !== undefined && (
            <span className="elapsed" aria-label="Elapsed time">
              {formatOffset(elapsed)}
            </span>
          )}
          <span className="channels">
            <span className="channel room">Room</span>
            {session.channels.includes("system") &&
              (callLost ? <span className="channel off">Call audio unavailable</span> : <span className="channel call">Call</span>)}
          </span>
          {live && (
            <span className="actions">
              {state.status === "recording" ? (
                <button disabled={busy} onClick={() => void send("session.pause")}>
                  Pause
                </button>
              ) : (
                <button disabled={busy} onClick={() => void send("session.resume")}>
                  Resume
                </button>
              )}
              <button className="danger" disabled={busy} onClick={() => void send("session.stop")}>
                Stop
              </button>
            </span>
          )}
        </div>
      )}

      {showHistory && (
        <HistoryDialog
          onOpen={(record) => {
            setLocalError(undefined);
            dispatch({ type: "record.loaded", record });
            setShowHistory(false);
          }}
          onClose={() => setShowHistory(false)}
        />
      )}
      {showSettings && (
        <SettingsDialog settings={settings} onChange={setSettings} onClose={() => setShowSettings(false)} whisper={whisper} onWhisper={setWhisper} />
      )}

      {error && (
        <div className={`banner ${error.fatal ? "fatal" : ""}`} role="alert">
          {errorCopy(error.code, error.fatal)}
          <button className="link" onClick={() => setLocalError(undefined)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="tabs" role="tablist" aria-label="View">
        <button role="tab" aria-selected={tab === "transcript"} onClick={() => setTab("transcript")}>
          Transcript
        </button>
        <button role="tab" aria-selected={tab === "notes"} onClick={() => setTab("notes")}>
          Notes
        </button>
      </div>
      <div className="panes" data-tab={tab}>
        <section className="transcript-pane" aria-label="Transcript">
          <div className="pane-head">
            <h2>Transcript</h2>
            {session && session.languages.length > 0 && <span className="muted small">Language: {session.languages.join(", ")}</span>}
          </div>
          <main
            ref={transcript}
            className="transcript"
            aria-live="polite"
            onScroll={(e) => setFollow((f) => onScrolled(f, isAtEnd(e.currentTarget), state.segments.length))}
          >
            {!live && state.segments.length === 0 && whisper && !whisper.ready ? (
              <div className="setup">
                <h2>Set up speech recognition</h2>
                <p className="muted">Transcription runs on this computer with Whisper. Pick a model to download once.</p>
                <WhisperPanel status={whisper} onStatus={setWhisper} />
              </div>
            ) : (
              state.segments.length === 0 &&
              partials.length === 0 && <p className="empty">{live ? "Listening…" : "Press Start listening to transcribe your microphone."}</p>
            )}
            {state.segments.map((s) => {
              const who = channelLabel(s.channel);
              return (
                <p key={s.id} id={`line-${s.id}`} className="line">
                  <time>{formatOffset(s.startMs)}</time>
                  <span className={`who ${who.className}`}>{who.label}</span>
                  <span className="text">
                    {s.text}
                    {s.language && <span className="lang">{s.language}</span>}
                  </span>
                </p>
              );
            })}
            {partials.map((p) => {
              const who = channelLabel(p.channel);
              return (
                <p key={`partial-${p.channel}`} className="line partial" aria-label="Still being heard">
                  <time>hearing</time>
                  <span className={`who ${who.className}`}>{who.label}</span>
                  <span className="text">{p.text}</span>
                </p>
              );
            })}
          </main>
          {newLines > 0 && (
            <button className="primary jump" onClick={jumpToLive}>
              Jump to live · {newLines} new {newLines === 1 ? "line" : "lines"}
            </button>
          )}
        </section>
        <NotesPanel
          state={state}
          notesOn={settings?.claudeKeySet ?? false}
          onOpenSettings={() => setShowSettings(true)}
          onRetrySummary={() => void retrySummary()}
          canRetry={canRetry}
          onShowSource={() => setTab("transcript")}
        />
      </div>
      <footer className="footer">
        <span className="local">Audio stays on this laptop.</span>
        <span>Speech is turned into text locally{settings?.claudeKeySet ? "; transcript text goes to Claude for notes." : "."}</span>
      </footer>
    </div>
  );
}
