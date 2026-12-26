import { speakerNames } from "@notetaker/core";
import type { NameSuggestion, SessionSpeakers, TranscriptSegment, VoiceMatch } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";
import { formatOffset } from "./transcript-state.js";

interface Props {
  sessionId: string;
  speakers: SessionSpeakers;
  segments: readonly TranscriptSegment[];
  keySet: boolean;
  onPlay: (segment: TranscriptSegment) => void;
  onChanged: () => void;
}

/** "Ana, Boro" → ["Ana", "Boro"]. */
export function parseNames(input: string): string[] {
  return [...new Set(input.split(/[,\n]/).map((n) => n.trim().slice(0, 80)).filter((n) => n !== ""))].slice(0, 20);
}

/** Names for the numbered speakers. Claude can suggest some; a suggestion
 *  shows the line it rests on and counts only once the user accepts it. */
export function SpeakerNames({ sessionId, speakers, segments, keySet, onPlay, onChanged }: Props) {
  const names = speakerNames(speakers);
  const numbers = [...new Set(speakers.turns.map((t) => t.speaker))].sort((a, b) => a - b);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [expected, setExpected] = useState("");
  const [suggestions, setSuggestions] = useState<NameSuggestion[]>();
  /** Speakers who sound like somebody remembered. */
  const [matches, setMatches] = useState<VoiceMatch[]>([]);
  const [remembered, setRemembered] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // Again after regrouping: the numbers then mean other people.
  useEffect(() => {
    void window.notetaker.speakers({ type: "speakers.recognize", sessionId }).then((r) => {
      if (r.ok) setMatches(r.matches ?? []);
    });
  }, [sessionId, speakers.createdAt]);

  async function remember() {
    setError(undefined);
    const r = await window.notetaker.speakers({ type: "speakers.remember", sessionId });
    if (r.ok) setRemembered(true);
    else setError(errorCopy(r.code));
  }

  async function rename(speaker: number, name: string) {
    setError(undefined);
    const r = await window.notetaker.speakers({ type: "speakers.rename", sessionId, speaker, name });
    if (!r.ok) return setError(errorCopy(r.code));
    setDrafts(({ [speaker]: _, ...rest }) => rest);
    setRemembered(false);
    setSuggestions((s) => s?.filter((x) => x.speaker !== speaker));
    onChanged();
  }

  async function suggest() {
    setError(undefined);
    setBusy(true);
    const r = await window.notetaker.speakers({ type: "speakers.suggest", sessionId, expectedNames: parseNames(expected) });
    setBusy(false);
    if (r.ok) setSuggestions(r.suggestions ?? []);
    else setError(errorCopy(r.code));
  }

  return (
    <>
      <ul className="names">
        {numbers.map((n) => {
          const suggestion = suggestions?.find((s) => s.speaker === n);
          const match = names.has(n) ? undefined : matches.find((m) => m.speaker === n);
          const line = suggestion && segments.find((s) => s.id === suggestion.segmentId);
          const value = drafts[n] ?? names.get(n) ?? "";
          return (
            <li key={n}>
              <form
                className="inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void rename(n, value);
                }}
              >
                <input aria-label={`Name of speaker ${n}`} value={value} maxLength={80} placeholder={`Speaker ${n}`} onChange={(e) => setDrafts((d) => ({ ...d, [n]: e.target.value }))} />
                <button type="submit" disabled={value.trim() === (names.get(n) ?? "")}>
                  Save
                </button>
              </form>
              {match && (
                <div className="suggestion small">
                  <span>
                    {match.confident ? "Sounds like" : "Might be"} <strong>{match.name}</strong>
                  </span>
                  <button className="link" onClick={() => void rename(n, match.name)}>
                    Accept
                  </button>
                </div>
              )}
              {suggestion && line && (
                <div className="suggestion small">
                  <span>
                    {suggestion.confident ? "Probably" : "Maybe"} <strong>{suggestion.name}</strong>: “{line.text}”
                  </span>
                  <button className="link" onClick={() => onPlay(line)}>
                    Play {formatOffset(line.startMs)}
                  </button>
                  <button className="link" onClick={() => void rename(n, suggestion.name)}>
                    Accept
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {names.size > 0 && (
        <div className="transcription">
          <button disabled={remembered} onClick={() => void remember()}>
            {remembered ? "Voices remembered" : "Remember these voices"}
          </button>
          <p className="muted small">Next time the app suggests these names by itself. The voices stay on this laptop; forget them in Settings.</p>
        </div>
      )}
      {error && <p role="alert" className="warn small">{error}</p>}
      {keySet && (
        <div className="transcription">
          <input aria-label="Who was there" value={expected} placeholder="Who was there? Ana, Boro, …" onChange={(e) => setExpected(e.target.value)} />
          <button disabled={busy} onClick={() => void suggest()}>
            {busy ? "Asking Claude…" : "Suggest names"}
          </button>
          <p className="muted small">{suggestions?.length === 0 ? "Nothing in the transcript shows who is who." : "Sends the transcript text to Claude. You decide on every name."}</p>
        </div>
      )}
    </>
  );
}
