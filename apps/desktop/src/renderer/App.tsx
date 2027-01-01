import { canContinue, ForgottenWatch, NO_STT_ENGINE, systemClock, type NotetakerErrorCode } from "@notetaker/core";
import type { Channel, RecordingChunk, SettingsView } from "@notetaker/protocol";
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Fragment } from "react";
import { GapLine } from "./GapLine.js";
import { HistoryPage } from "./HistoryPage.js";
import { StartPage, type StartForm } from "./StartPage.js";
import { SummaryPage } from "./SummaryPage.js";
import { keysFor, shortcutFor, type ShortcutAction } from "../shared/shortcuts.js";
import { loadSession } from "./sessions.js";
import { NotesPanel } from "./NotesPanel.js";
import { SettingsPage } from "./SettingsPage.js";
import { useWhisperStatus } from "./WhisperPanel.js";
import { canRetryLive, liveErrorCopy, micErrorCode } from "./errors.js";
import { startCapture, type Capture } from "./audio/capture.js";
import { CAPTURE_RATE, listMicrophones, openMic, openSystemAudio } from "./audio/mic.js";
import { openChosenMicrophone } from "./microphones.js";
import { NEW_METER, RecordingPanel, type ChannelMeter } from "./RecordingPanel.js";
import { channelLabel, elapsedMs, levelPercent, FOLLOWING, isAtEnd, newLinesSince, onScrolled, placeGaps, SILENCE_PEAK, SILENCE_WARN_MS, type Follow } from "./live-view.js";
import { formatOffset, initialTranscript, parseLanguages, reduceTranscript } from "./transcript-state.js";

type LocalError = { code: NotetakerErrorCode; fatal: boolean } | undefined;

/** Problems the operating system's sound settings can help with. */
const MIC_ERRORS: ReadonlySet<string> = new Set<NotetakerErrorCode>(["MIC_NOT_FOUND", "MIC_FAILED", "CAPTURE_LOST"]);

export function App() {
  const [state, dispatch] = useReducer(reduceTranscript, initialTranscript);
  const [form, setForm] = useState<StartForm>({ title: "", profile: "meeting", callAudio: false, liveTranscript: false, liveEngine: "local", languages: "", shareWith: [] });
  /** The start form, or the open session (live, or opened from history). */
  const [page, setPage] = useState<"start" | "session" | "history" | "settings">("start");
  const [settings, setSettings] = useState<SettingsView>();
  const [whisper, setWhisper] = useWhisperStatus();
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<LocalError>();
  /** The chosen microphone wasn't connected, so the default one records: its name. */
  const [micMissing, setMicMissing] = useState<string>();
  // The capture outlives a render: it opens the microphone chosen by then.
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  /** Open captures: the mic, plus call audio when the session records it. */
  const mic = useRef<Capture | undefined>(undefined);
  const [meters, setMeters] = useState<Partial<Record<Channel, ChannelMeter>>>({});
  /** Notices when everybody left and nobody pressed Stop. */
  const watch = useRef<ForgottenWatch | undefined>(undefined);
  const [forgotten, setForgotten] = useState<"asking" | "stop-quiet" | "stop-slept">();
  const transcript = useRef<HTMLElement>(null);
  const [follow, setFollow] = useState<Follow>(FOLLOWING);
  const [tab, setTab] = useState<"transcript" | "notes">("transcript");
  const [now, setNow] = useState(() => systemClock.now());

  useEffect(() => {
    const off = window.notetaker.onEvent(dispatch);
    void window.notetaker.attach().then((record) => {
      if (record) dispatch({ type: "session.attached", record });
    });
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
  // Paused means the microphone is off, however the pause was asked for.
  const statusRef = useRef(state.status);
  statusRef.current = state.status;
  useEffect(() => {
    if (state.status === "paused") void mic.current?.pause();
    else if (state.status === "recording") {
      // A pause is no quiet, and no sleep either.
      watch.current?.stillHere(systemClock.now());
      mic.current?.resume();
    }
    if (state.status === "paused") setForgotten(undefined);
  }, [state.status]);

  const sessionId = state.session?.id;

  // The live transcript lost its speech service and gave up: it can be asked again.
  const retryable = live && canRetryLive(state.session?.sttEngine, state.error);
  const [online, setOnline] = useState(() => navigator.onLine);
  /** Asked again; no words or error came back yet. */
  const [retrying, setRetrying] = useState(false);
  async function retryLive() {
    if (!sessionId) return;
    const result = await window.notetaker.command({ type: "transcript.retry", sessionId });
    if (!result.ok) return setLocalError({ code: result.code, fatal: false });
    dispatch({ type: "error.cleared" });
    setLocalError(undefined);
    setRetrying(true);
  }
  const retryRef = useRef({ retryable, retryLive });
  retryRef.current = { retryable, retryLive };
  // When the network comes back, it is asked again without a press.
  useEffect(() => {
    const changed = () => {
      setOnline(navigator.onLine);
      if (navigator.onLine && retryRef.current.retryable) void retryRef.current.retryLive();
    };
    window.addEventListener("online", changed);
    window.addEventListener("offline", changed);
    return () => {
      window.removeEventListener("online", changed);
      window.removeEventListener("offline", changed);
    };
  }, []);
  // Words or a new error are the answer.
  useEffect(() => setRetrying(false), [state.segments.length, state.partials, state.error, live]);

  // An interrupted recording can go on while its last audio is recent.
  const [continuable, setContinuable] = useState(false);
  const interrupted = state.interrupted;
  useEffect(() => {
    setContinuable(false);
    if (!interrupted) return;
    let current = true;
    void window.notetaker.recordingParts(interrupted.id).then((r) => {
      if (current) setContinuable(canContinue(interrupted, r.ok ? r.parts : [], systemClock.now()));
    });
    return () => {
      current = false;
    };
  }, [interrupted]);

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
    // Not while paused: a window that loads then opens the mic on resume.
    if (state.status !== "recording" || mic.current || micStarting.current || !sessionId) return;
    micStarting.current = true;
    const wantsSystem = state.session?.channels.includes("system") ?? false;
    void openCaptures(sessionId, wantsSystem, state.session?.sttEngine !== NO_STT_ENGINE).finally(() => {
      micStarting.current = false;
    });
    // Opening depends only on the session; its channels don't change.
  }, [state.status, sessionId]);

  /** The mic is required; call audio is best effort (the session goes on
   *  with the mic alone if it can't be captured). */
  async function openCaptures(id: string, wantsSystem: boolean, liveTranscript: boolean) {
    const options = (channel: Channel) => {
      const patch = (change: Partial<ChannelMeter>) => setMeters((m) => ({ ...m, [channel]: { ...(m[channel] ?? NEW_METER), ...change } }));
      let heardAt = systemClock.now();
      return {
        sessionId: id,
        channel,
        send: (chunk: RecordingChunk) => window.notetaker.pushRecording(chunk),
        onDevice: (ok: boolean) => {
          patch({ deviceOk: ok });
          setProblem("CAPTURE_LOST", !ok);
        },
        onSaving: (ok: boolean) => setProblem("RECORDING_WRITE_FAILED", !ok),
        onSaved: (savedBytes: number) => patch({ savedBytes }),
        onLevel: (peak: number) => {
          const at = systemClock.now();
          if (peak > SILENCE_PEAK) heardAt = at;
          patch({ peak, silent: at - heardAt > SILENCE_WARN_MS });
          // People on the call count as well as people in the room.
          if (channel === "system") callPeak = peak;
          else checkForgotten(Math.max(peak, callPeak), at);
        },
        ...(liveTranscript && {
          onPcm: (samples: Int16Array<ArrayBuffer>) => window.notetaker.pushAudio({ channel, sampleRate: CAPTURE_RATE, samples }),
        }),
      };
    };
    setMeters({});
    setForgotten(undefined);
    setMicMissing(undefined);
    watch.current = new ForgottenWatch(systemClock.now());
    let callPeak = 0;
    let micCapture: Capture;
    try {
      // Live transcription keeps the processing it was tuned with.
      const all = settings?.micProcessing ?? true;
      const processing = liveTranscript
        ? { echoCancellation: all, noiseSuppression: all, autoGainControl: all }
        : { echoCancellation: all && wantsSystem, noiseSuppression: false, autoGainControl: all };
      micCapture = await startCapture({
        ...options("mic"),
        // Also when the microphone is opened again after it was lost.
        open: async () => {
          const { stream, missing } = await openChosenMicrophone({ list: listMicrophones, open: (deviceId) => openMic(processing, deviceId) }, settingsRef.current?.microphone);
          setMicMissing(missing ? missing.label || "The chosen microphone" : undefined);
          return stream;
        },
      });
    } catch (e) {
      console.warn("microphone failed to start", e);
      setLocalError({ code: micErrorCode(e), fatal: true });
      await window.notetaker.command({ type: "session.stop", sessionId: id });
      return;
    }
    let system: Capture | undefined;
    if (wantsSystem) {
      try {
        system = await startCapture({ ...options("system"), open: openSystemAudio });
      } catch (e) {
        console.warn("system audio failed to start", e);
        setLocalError({ code: "SYSTEM_AUDIO_FAILED", fatal: false });
      }
    }
    const both: Capture = {
      pause: async () => {
        await Promise.all([micCapture.pause(), system?.pause()]);
      },
      resume: () => {
        micCapture.resume();
        system?.resume();
      },
      stop: async () => {
        await Promise.all([micCapture.stop(), system?.stop()]);
      },
    };
    // The session may have ended or been paused while the devices were opening.
    if (!liveRef.current) return void both.stop();
    mic.current = both;
    if (statusRef.current === "paused") void both.pause();
  }

  function checkForgotten(peak: number, at: number) {
    const w = watch.current;
    if (!w || statusRef.current !== "recording") return;
    const action = w.level(peak, at);
    if (action === "remind") {
      setForgotten("asking");
      new Notification("Still recording?", { body: "Nobody has talked for 15 minutes. Notetaker stops by itself after 45." });
    } else if (action !== "none") {
      watch.current = undefined;
      setForgotten(action);
      void stopRef.current();
    } else if (!w.quiet) {
      setForgotten((f) => (f === "asking" ? undefined : f));
    }
  }

  /** Shows a capture problem while it lasts. */
  function setProblem(code: "CAPTURE_LOST" | "RECORDING_WRITE_FAILED", on: boolean) {
    if (on) setLocalError({ code, fatal: false });
    else setLocalError((e) => (e?.code === code ? undefined : e));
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
        liveTranscript: form.liveTranscript,
        ...(form.liveTranscript && { liveEngine: form.liveEngine }),
        shareWith: form.shareWith,
      });
      // The mic starts when the session does (below), however it was started.
      if (!result.ok) setLocalError({ code: result.code, fatal: true });
    } finally {
      setBusy(false);
    }
  }

  /** Goes on recording the open, interrupted session. */
  async function continueRecording() {
    if (!interrupted) return;
    setBusy(true);
    setLocalError(undefined);
    try {
      const result = await window.notetaker.command({ type: "session.continue", sessionId: interrupted.id });
      // As with a new session, the mic opens when the session starts.
      if (!result.ok) {
        setLocalError({ code: result.code, fatal: false });
        setContinuable(false);
      }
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

  // The capture outlives a render: it has to stop the session as it is now.
  const stopRef = useRef(() => send("session.stop"));
  stopRef.current = () => send("session.stop");

  const error = localError ?? state.error;
  const partials = Object.values(state.partials);
  const gaps = useMemo(() => placeGaps(state.segments, state.gaps), [state.segments, state.gaps]);
  const ended = state.status === "done" || state.status === "failed";
  const canRetry = ended && !state.summary && state.error?.code === "SUMMARY_FAILED";
  const session = state.session;
  const open = session !== undefined;
  const recordOnly = session?.sttEngine === NO_STT_ENGINE;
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
        if (!live && state.status !== "finalizing" && !busy) void start();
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
        {onSessionPage && !ended && (
          <>
            <span className={`session-title ${story ? "story" : ""}`}>{session.title}</span>
            {profileTitle && <span className={`badge ${story ? "gold" : ""}`}>{profileTitle}</span>}
          </>
        )}
      </header>

      {open && !ended && (onSessionPage || live) && (
        <div className={`statusbar ${pill.className}`}>
          <span className={`rec-pill ${pill.className}`} role="status">
            <span className="dot" aria-hidden />
            {pill.label}
          </span>
          {elapsed !== undefined && (
            <span className="elapsed" aria-label="Elapsed time">
              {formatOffset(elapsed)}
            </span>
          )}
          {session.channels.map((channel) => {
            const { label } = channelLabel(channel);
            if (channel === "system" && callLost) return <span key={channel} className="bar-level off">Call audio unavailable</span>;
            const percent = state.status === "recording" ? levelPercent(meters[channel]?.peak ?? 0) : 0;
            return (
              <span key={channel} className="bar-level">
                {label}
                <span role="meter" aria-label={`${label} level`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                  <span style={{ width: `${percent}%` }} />
                </span>
              </span>
            );
          })}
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
              <button className="stop" disabled={busy} onClick={() => void send("session.stop")} aria-keyshortcuts="Control+Shift+S">
                Stop <kbd>{keysFor("stop")}</kbd>
              </button>
            </span>
          )}
        </div>
      )}


      {forgotten === "asking" && live && (
        <div className="banner" role="alert">
          <span className="grow">
            <strong>Still recording?</strong> Nobody has talked for a while. The recording stops by itself after 45 quiet minutes.
          </span>
          <button
            onClick={() => {
              watch.current?.stillHere(systemClock.now());
              setForgotten(undefined);
            }}
          >
            Keep recording
          </button>
          <button className="danger" onClick={() => void send("session.stop")}>
            Stop now
          </button>
        </div>
      )}
      {(forgotten === "stop-quiet" || forgotten === "stop-slept") && !live && (
        <div className="banner" role="status">
          <span className="grow">
            {forgotten === "stop-slept" ? "The recording was stopped because the laptop had been asleep." : "The recording was stopped because nobody had talked for 45 minutes."} Everything up to then is saved.
          </span>
          <button className="link" onClick={() => setForgotten(undefined)}>
            Dismiss
          </button>
        </div>
      )}

      {micMissing !== undefined && live && (
        <div className="banner" role="status">
          <span className="grow">
            <strong>{micMissing}</strong> isn't connected, so this session is recorded with the computer's default microphone.
          </span>
          <button className="link" onClick={() => setMicMissing(undefined)}>
            Dismiss
          </button>
        </div>
      )}

      {error && (
        <div className="banner err" role="alert">
          <span className="grow">
            {liveErrorCopy(live ? session?.sttEngine : undefined, error)}
            {retryable && error === state.error && !online && " No internet connection: Notetaker tries again by itself when it is back."}
          </span>
          {retryable && error === state.error && (
            <button disabled={!online} onClick={() => void retryLive()}>
              Try Soniox again
            </button>
          )}
          {settings?.soundSettings && MIC_ERRORS.has(error.code) && (
            <button className="link" onClick={() => void window.notetaker.settings({ type: "settings.openSoundSettings" })}>
              Open sound settings
            </button>
          )}
          <button
            className="link"
            onClick={() => {
              setLocalError(undefined);
              if (!localError) dispatch({ type: "error.cleared" });
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      {retrying && live && !error && (
        <div className="banner" role="status">
          <span className="grow">Asking Soniox again. Words show up here once it answers; the recording never stopped.</span>
        </div>
      )}

      {onSessionPage && continuable && !live && (
        <div className="banner" role="status">
          <span className="grow">This recording was interrupted. You can go on recording into the same session, or use it as it is.</span>
          <button className="primary" disabled={busy} onClick={() => void continueRecording()}>
            Continue recording
          </button>
        </div>
      )}

      {page === "settings" ? (
        <SettingsPage settings={settings} onChange={setSettings} whisper={whisper} onWhisper={setWhisper} />
      ) : page === "history" ? (
        <HistoryPage settings={settings} onOpen={(id) => void openStored(id)} onNew={live || state.status === "finalizing" ? undefined : () => setPage("start")} />
      ) : !onSessionPage ? (
        <StartPage
          form={form}
          onChange={setForm}
          onStart={() => void start()}
          busy={busy}
          settings={settings}
          whisperReady={whisper?.ready ?? false}
          onOpenSession={(id) => void openStored(id)}
          onShowHistory={() => setPage("history")}
          onOpenSettings={() => setPage("settings")}
          onSettings={setSettings}
        />
      ) : ended ? (
        <SummaryPage state={state} settings={settings} canRetry={canRetry} onRetrySummary={() => void retrySummary()} onTranscribed={() => session && void openStored(session.id)} />
      ) : recordOnly ? (
        <RecordingPanel channels={session.channels.filter((c) => c === "mic" || !callLost)} meters={meters} paused={state.status === "paused"} />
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
              {state.segments.length === 0 && partials.length === 0 && <p className="empty">{live ? "Listening. Words show up here a few seconds after somebody talks." : "Nothing was transcribed in this session."}</p>}
              {state.segments.map((s) => {
                const who = channelLabel(s.channel);
                return (
                  <Fragment key={s.id}>
                    {gaps.before.get(s.id)?.map((gap) => <GapLine key={`${gap.channel}-${gap.startMs}`} gap={gap} ended={false} />)}
                    <p id={`line-${s.id}`} className="line">
                      <time>{formatOffset(s.startMs)}</time>
                      <span className={`who ${who.className}`}>{who.label}</span>
                      <span className="text">
                        {s.text}
                        {s.language && <span className="lang">{s.language}</span>}
                      </span>
                    </p>
                  </Fragment>
                );
              })}
              {gaps.atEnd.map((gap) => (
                <GapLine key={`${gap.channel}-${gap.startMs}`} gap={gap} ended={false} />
              ))}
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
      {onSessionPage && !ended && (
        <footer className="footer">
          <span className="local">Audio is saved on this laptop.</span>
          {!recordOnly && (
            <>
              {session.sttEngine.startsWith("soniox") ? <span className="send">Soniox gets the audio as you speak.</span> : <span>Speech is turned into text on this laptop.</span>}
              {settings?.claudeKeySet && <span className="send">Claude gets the words for the notes.</span>}
            </>
          )}
          <span className={sharedWith.length > 0 ? "send" : ""}>{sharedWith.length > 0 ? `${recordOnly ? "Shared with" : "Sending notes to"} ${sharedWith.join(", ")}` : "No app receives this session"}</span>
        </footer>
      )}
    </div>
  );
}
