import { systemClock, type NotetakerErrorCode } from "@notetaker/core";
import type { SettingsView } from "@notetaker/protocol";
import { useEffect, useReducer, useRef, useState } from "react";
import { HistoryPage } from "./HistoryPage.js";
import { StartPage, type StartForm } from "./StartPage.js";
import { SummaryPage } from "./SummaryPage.js";
import { keysFor, shortcutFor, type ShortcutAction } from "../shared/shortcuts.js";
import { loadSession } from "./sessions.js";
import { NotesPanel } from "./NotesPanel.js";
import { SettingsPage } from "./SettingsPage.js";
import { useWhisperStatus, WhisperPanel } from "./WhisperPanel.js";
import { errorCopy, micErrorCode } from "./errors.js";
import { startMic, startSystemAudio, CAPTURE_RATE, type MicCapture } from "./audio/mic.js";
import { channelLabel, elapsedMs, FOLLOWING, isAtEnd, newLinesSince, onScrolled, type Follow } from "./live-view.js";
import { formatOffset, initialTranscript, parseLanguages, reduceTranscript } from "./transcript-state.js";

type LocalError = { code: NotetakerErrorCode; fatal: boolean } | undefined;

export function App() {
  const [state, dispatch] = useReducer(reduceTranscript, initialTranscript);
  const [form, setForm] = useState<StartForm>({ title: "", profile: "meeting", callAudio: false, languages: "", shareWith: [] });
  /** The start form, or the open session (live, or opened from history). */
  const [page, setPage] = useState<"start" | "session" | "history" | "settings">("start");
  const [settings, setSettings] = useState<SettingsView>();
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
  // Loaded at start, and again whenever Settings opens (delivery status moves).
  useEffect(() => {
    if (page !== "start" && page !== "settings") return;
    void window.notetaker.settings({ type: "settings.get" }).then((r) => {
      if (r.ok) setSettings(r.settings);
    });
  }, [page]);
  // New lines keep the view at the end, unless the reader scrolled up.
  useEffect(() => {
    const el = transcript.current;
    if (el && follow.following) el.scrollTop = el.scrollHeight;
  }, [state.segments.length, state.partials, follow.following]);
  // A new or reopened session is shown, starting at the end.
  useEffect(() => {
    setFollow(FOLLOWING);
    if (state.session) setPage("session");
  }, [state.session?.id]);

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
        title: form.title.trim() || "Untitled session",
        channels: form.callAudio && settings?.systemAudio ? ["mic", "system"] : ["mic"],
        profile: form.profile,
        languages: parseLanguages(form.languages),
        shareWith: form.shareWith,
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

  const onSessionPage = page === "session" && open;

  /** Keyboard shortcuts, in the window or (when turned on) in the background. */
  function runShortcut(action: ShortcutAction) {
    switch (action) {
      case "start":
        if (!live && state.status !== "finalizing" && whisper?.ready && !busy) void start();
        break;
      case "pause-resume":
        if (state.status === "recording") void send("session.pause");
        else if (state.status === "paused") void send("session.resume");
        break;
      case "stop":
        if (live) void send("session.stop");
        break;
      case "jump-to-live":
        if (onSessionPage && !ended) {
          setTab("transcript");
          jumpToLive();
        }
        break;
    }
  }
  const shortcut = useRef(runShortcut);
  shortcut.current = runShortcut;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = shortcutFor(e);
      // End keeps its usual meaning inside text fields.
      if (!action || (action === "jump-to-live" && e.target instanceof HTMLInputElement)) return;
      e.preventDefault();
      shortcut.current(action);
    };
    window.addEventListener("keydown", onKey);
    const off = window.notetaker.onShortcut((action) => shortcut.current(action));
    return () => {
      window.removeEventListener("keydown", onKey);
      off();
    };
  }, []);
  const sharedWith = settings?.integrations.filter((a) => session?.shareWith?.includes(a.id)).map((a) => a.title) ?? [];

  async function openStored(id: string) {
    const r = await loadSession(id);
    if ("message" in r) return setLocalError({ code: "SESSION_NOT_FOUND", fatal: false });
    setLocalError(undefined);
    dispatch({ type: "record.loaded", record: r.record });
    setPage("session");
  }

  return (
    <div className="app">
      <header className="appbar">
        <span className="brand">
          <span className="brand-mark" aria-hidden />
          Notetaker
        </span>
        <nav aria-label="Main" className="nav">
          <button aria-current={page === "start" ? "page" : undefined} disabled={live || state.status === "finalizing"} onClick={() => setPage("start")}>
            New session
          </button>
          {open && (
            <button aria-current={onSessionPage ? "page" : undefined} onClick={() => setPage("session")}>
              {live ? "Live session" : "Session"}
            </button>
          )}
          <button aria-current={page === "history" ? "page" : undefined} onClick={() => setPage("history")}>
            History
          </button>
          <button aria-current={page === "settings" ? "page" : undefined} onClick={() => setPage("settings")}>
            Settings
          </button>
        </nav>
        {onSessionPage && (
          <>
            <span className={`session-title ${story ? "story" : ""}`}>{session.title}</span>
            {profileTitle && <span className={`badge ${story ? "gold" : ""}`}>{profileTitle}</span>}
          </>
        )}
      </header>

      {onSessionPage && !ended && (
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
                <button disabled={busy} onClick={() => void send("session.pause")} aria-keyshortcuts="Control+Shift+P">
                  Pause <kbd>{keysFor("pause-resume")}</kbd>
                </button>
              ) : (
                <button disabled={busy} onClick={() => void send("session.resume")} aria-keyshortcuts="Control+Shift+P">
                  Resume <kbd>{keysFor("pause-resume")}</kbd>
                </button>
              )}
              <button className="danger" disabled={busy} onClick={() => void send("session.stop")} aria-keyshortcuts="Control+Shift+S">
                Stop <kbd>{keysFor("stop")}</kbd>
              </button>
            </span>
          )}
        </div>
      )}


      {error && (
        <div className={`banner ${error.fatal ? "fatal" : ""}`} role="alert">
          {errorCopy(error.code, error.fatal)}
          <button className="link" onClick={() => setLocalError(undefined)}>
            Dismiss
          </button>
        </div>
      )}

      {page === "settings" ? (
        <SettingsPage settings={settings} onChange={setSettings} whisper={whisper} onWhisper={setWhisper} />
      ) : page === "history" ? (
        <HistoryPage settings={settings} onOpen={(id) => void openStored(id)} />
      ) : !onSessionPage ? (
        whisper && !whisper.ready ? (
          <div className="page">
            <div className="setup">
              <h1>Set up speech recognition</h1>
              <p className="muted">Notetaker turns speech into text on this laptop, so your audio never has to leave it. That needs one download; after that, listening works offline.</p>
              <WhisperPanel status={whisper} onStatus={setWhisper} />
            </div>
          </div>
        ) : (
          <StartPage
            form={form}
            onChange={setForm}
            onStart={() => void start()}
            busy={busy}
            settings={settings}
            onOpenSession={(id) => void openStored(id)}
            onShowHistory={() => setPage("history")}
          />
        )
      ) : ended ? (
        <SummaryPage state={state} settings={settings} canRetry={canRetry} onRetrySummary={() => void retrySummary()} />
      ) : (
        <>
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
              {state.segments.length === 0 && partials.length === 0 && <p className="empty">{live ? "Listening…" : "Nothing was transcribed in this session."}</p>}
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
              <button className="primary jump" onClick={jumpToLive} aria-keyshortcuts="End">
                Jump to live · {newLines} new {newLines === 1 ? "line" : "lines"} <kbd>{keysFor("jump-to-live")}</kbd>
              </button>
            )}
          </section>
          <NotesPanel
            state={state}
            notesOn={settings?.claudeKeySet ?? false}
            onOpenSettings={() => setPage("settings")}
            onRetrySummary={() => void retrySummary()}
            canRetry={canRetry}
            onShowSource={() => setTab("transcript")}
          />
        </div>
        </>
      )}
      <footer className="footer">
        <span className="local">Audio stays on this laptop.</span>
        <span>Speech is turned into text locally{settings?.claudeKeySet ? "; transcript text goes to Claude for notes." : "."}</span>
        {onSessionPage && <span className={sharedWith.length > 0 ? "send" : ""}>{sharedWith.length > 0 ? `Sending notes to ${sharedWith.join(", ")}` : "No app receives this session"}</span>}
      </footer>
    </div>
  );
}
