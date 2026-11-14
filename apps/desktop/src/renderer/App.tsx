import type { NotetakerErrorCode } from "@notetaker/core";
import type { SettingsView } from "@notetaker/protocol";
import { useEffect, useReducer, useRef, useState } from "react";
import { HistoryDialog } from "./HistoryDialog.js";
import { NotesPanel } from "./NotesPanel.js";
import { SettingsDialog } from "./SettingsDialog.js";
import { useWhisperStatus, WhisperPanel } from "./WhisperPanel.js";
import { errorCopy, micErrorCode } from "./errors.js";
import { startMic, startSystemAudio, CAPTURE_RATE, type MicCapture } from "./audio/mic.js";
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
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const off = window.notetaker.onEvent(dispatch);
    return () => off();
  }, []);
  useEffect(() => {
    void window.notetaker.settings({ type: "settings.get" }).then((r) => {
      if (r.ok) setSettings(r.settings);
    });
  }, []);
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [state.segments.length, state.partials]);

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

  return (
    <div className="app">
      <header className="bar">
        {live ? (
          <span className={`rec ${state.status === "paused" ? "paused" : ""}`} role="status">
            <span className="dot" aria-hidden /> {state.status === "paused" ? "Paused" : "Recording"}
          </span>
        ) : (
          <span className="idle-label">{state.status === "finalizing" ? "Finishing…" : "Not recording"}</span>
        )}
        <span className="spacer" />
        {!live && state.status !== "finalizing" && (
          <>
            <input
              aria-label="Session title"
              placeholder="Session title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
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
            <button className="primary" disabled={busy} onClick={() => void start()}>
              Start
            </button>
          </>
        )}
        {state.status === "recording" && (
          <button disabled={busy} onClick={() => void send("session.pause")}>
            Pause
          </button>
        )}
        {state.status === "paused" && (
          <button disabled={busy} onClick={() => void send("session.resume")}>
            Resume
          </button>
        )}
        {live && (
          <button className="danger" disabled={busy} onClick={() => void send("session.stop")}>
            Stop
          </button>
        )}
        {!live && state.status !== "finalizing" && <button onClick={() => setShowHistory(true)}>History</button>}
        <button aria-label="Settings" title="Settings" onClick={() => setShowSettings(true)}>
          Settings
        </button>
      </header>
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

      <div className="panes">
      <main className="transcript" aria-live="polite">
        {!live && state.segments.length === 0 && whisper && !whisper.ready ? (
          <div className="setup">
            <h2>Set up speech recognition</h2>
            <p className="muted">Transcription runs on this computer with Whisper. Pick a model to download once.</p>
            <WhisperPanel status={whisper} onStatus={setWhisper} />
          </div>
        ) : (
          state.segments.length === 0 &&
          partials.length === 0 && <p className="empty">{live ? "Listening…" : "Press Start to transcribe your microphone."}</p>
        )}
        {state.segments.map((s) => (
          <p key={s.id} id={`line-${s.id}`} className="line">
            <time>{formatOffset(s.startMs)}</time>
            <span>{s.text}</span>
            {s.channel === "system" && <span className="lang">call</span>}
            {s.language && <span className="lang">{s.language}</span>}
          </p>
        ))}
        {partials.map((p) => (
          <p key={`partial-${p.channel}`} className="line partial">
            <time>{formatOffset(p.startMs)}</time>
            <span>{p.text}</span>
          </p>
        ))}
        <div ref={bottom} />
      </main>
      <NotesPanel
        state={state}
        notesOn={settings?.claudeKeySet ?? false}
        onOpenSettings={() => setShowSettings(true)}
        onRetrySummary={() => void retrySummary()}
        canRetry={canRetry}
      />
      </div>
    </div>
  );
}
