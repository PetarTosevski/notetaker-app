import type { Trim, TrimOption } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";
import { formatDuration } from "./sessions.js";
import { clockTime, offsetAt } from "./transcript-state.js";

interface Props {
  sessionId: string;
  startedAt: number;
  onPlay: (ms: number) => void;
  /** Audio in the stretch now in use. */
  onChosen: (audioMs: number) => void;
}

const same = (a: Trim | null, b: Trim | null) => (a === null || b === null ? a === b : Math.abs(a.startMs - b.startMs) < 2_000 && Math.abs(a.endMs - b.endMs) < 2_000);

/** Asks how much of a recording to transcribe: up to a long break, up to
 *  where people stopped, or all of it. One is recommended and preselected. */
export function TrimPanel({ sessionId, startedAt, onPlay, onChosen }: Props) {
  const [options, setOptions] = useState<TrimOption[]>();
  const [trim, setTrim] = useState<Trim | null>(null);
  const [custom, setCustom] = useState(false);
  const [error, setError] = useState<string>();

  const show = (r: { trim: Trim | null; options: TrimOption[] }) => {
    const match = r.options.find((o) => same(o.trim, r.trim));
    setOptions(r.options);
    setTrim(r.trim);
    setCustom(!match);
    onChosen(match?.audioMs ?? (r.trim ? r.trim.endMs - r.trim.startMs : 0));
  };
  useEffect(() => {
    void window.notetaker.trimOptions(sessionId).then((r) => (r.ok ? show(r) : setError(errorCopy(r.code))));
    // onChosen only stores a number.
  }, [sessionId]);

  async function choose(next: Trim | null) {
    setError(undefined);
    const r = await window.notetaker.setTrim(sessionId, next);
    if (r.ok) show(r);
    else setError(errorCopy(r.code));
  }

  if (!options) {
    if (error) return <p role="alert" className="notice warn">{error}</p>;
    return (
      <div className="progress-row">
        <progress aria-label="Listening for dead time" />
        <span className="muted small">Listening for when people stop talking…</span>
      </div>
    );
  }
  // One way only: nothing to ask.
  if (options.length === 1 && !custom) return null;

  return (
    <fieldset className="field trim-options">
      <legend>How much should be transcribed?</legend>
      <div className="cards stack">
      {options.map((o, i) => (
        <label key={i} className={`card ${!custom && same(o.trim, trim) ? "selected" : ""}`}>
          <input type="radio" name="trim" checked={!custom && same(o.trim, trim)} onChange={() => void choose(o.trim)} />
          <span>
            <strong>
              {o.trim ? `${o.trim.startMs > 0 ? `${clockTime(startedAt, o.trim.startMs)} – ` : "Until "}${clockTime(startedAt, o.trim.endMs)}` : "The whole recording"} · {formatDuration(o.audioMs)}
            </strong>
            <span className="muted small">
              {o.trim === null ? "Including breaks and dead time." : `Nobody talks for ${formatDuration(o.quietMs ?? 0)} after that.`}
            </span>
          </span>
          {o.recommended && <span className="badge ok">Recommended</span>}
          {o.trim && (
            <button type="button" className="link" onClick={() => onPlay(Math.max(0, o.trim!.endMs - MARGIN_MS - 10_000))}>
              Hear the end
            </button>
          )}
        </label>
      ))}
      <label className={`card ${custom ? "selected" : ""}`}>
        <input type="radio" name="trim" checked={custom} onChange={() => setCustom(true)} />
        <span>
          <strong>Another time</strong>
          {!custom && <span className="muted small">Choose the start and the end yourself.</span>}
          {custom && <CustomTrim startedAt={startedAt} trim={trim} onSave={(t) => void choose(t)} />}
        </span>
      </label>
      </div>
      {error && <p role="alert" className="notice warn">{error}</p>}
    </fieldset>
  );
}

/** The app keeps a minute after the last words. */
const MARGIN_MS = 60_000;

function CustomTrim({ startedAt, trim, onSave }: { startedAt: number; trim: Trim | null; onSave: (trim: Trim) => void }) {
  const [from, setFrom] = useState(clockTime(startedAt, trim?.startMs ?? 0));
  const [to, setTo] = useState(trim ? clockTime(startedAt, trim.endMs) : "");
  const startMs = offsetAt(startedAt, from);
  const endMs = offsetAt(startedAt, to);
  const valid = startMs !== undefined && endMs !== undefined && endMs > startMs;
  return (
    <span className="trim-row">
      <label>
        From <input className="mono" value={from} onChange={(e) => setFrom(e.target.value)} />
      </label>
      <label>
        until <input className="mono" value={to} placeholder="23:30" onChange={(e) => setTo(e.target.value)} />
      </label>
      <button type="button" disabled={!valid} onClick={() => valid && onSave({ startMs, endMs })}>
        Use
      </button>
      {valid && <span className="muted small">{formatDuration(endMs - startMs)}</span>}
    </span>
  );
}
