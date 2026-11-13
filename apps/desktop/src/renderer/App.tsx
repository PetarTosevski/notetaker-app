import type { NotetakerErrorCode } from "@notetaker/core";
import { useEffect, useReducer, useRef, useState } from "react";
import { errorCopy, micErrorCode } from "./errors.js";
import { startMic, CAPTURE_RATE, type MicCapture } from "./audio/mic.js";
import { formatOffset, initialTranscript, parseLanguages, reduceTranscript } from "./transcript-state.js";

type LocalError = { code: NotetakerErrorCode; fatal: boolean } | undefined;

export function App() {
  const [state, dispatch] = useReducer(reduceTranscript, initialTranscript);
  const [title, setTitle] = useState("");
  const [languages, setLanguages] = useState("");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<LocalError>();
  const mic = useRef<MicCapture | undefined>(undefined);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const off = window.notetaker.onEvent(dispatch);
    return () => off();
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

  async function start() {
    setBusy(true);
    setLocalError(undefined);
    try {
      const result = await window.notetaker.command({
        type: "session.start",
        title: title.trim() || "Untitled session",
        channels: ["mic"],
        languages: parseLanguages(languages),
      });
      if (!result.ok) return setLocalError({ code: result.code, fatal: true });
      try {
        mic.current = await startMic((samples) =>
          window.notetaker.pushAudio({ channel: "mic", sampleRate: CAPTURE_RATE, samples }),
        );
      } catch (e) {
        console.warn("microphone failed to start", e);
        setLocalError({ code: micErrorCode(e), fatal: true });
        await window.notetaker.command({ type: "session.stop", sessionId: result.session.id });
      }
    } finally {
      setBusy(false);
    }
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
      </header>

      {error && (
        <div className={`banner ${error.fatal ? "fatal" : ""}`} role="alert">
          {errorCopy(error.code, error.fatal)}
          <button className="link" onClick={() => setLocalError(undefined)}>
            Dismiss
          </button>
        </div>
      )}

      <main className="transcript" aria-live="polite">
        {state.segments.length === 0 && partials.length === 0 && (
          <p className="empty">{live ? "Listening…" : "Press Start to transcribe your microphone."}</p>
        )}
        {state.segments.map((s) => (
          <p key={s.id} className="line">
            <time>{formatOffset(s.startMs)}</time>
            <span>{s.text}</span>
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
    </div>
  );
}
