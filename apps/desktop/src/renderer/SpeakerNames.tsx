import { speakerNames } from "@notetaker/core";
import type { Channel, NameSuggestion, SessionSpeakers, TranscriptSegment, VoiceMatch } from "@notetaker/protocol";
import { useEffect, useMemo, useState } from "react";
import { errorCopy } from "./errors.js";
import { PlayIcon } from "./icons.js";
import { voiceClass, voiceTalk } from "./session-view.js";
import { formatDuration } from "./sessions.js";
import { formatOffset } from "./transcript-state.js";

interface Props {
  sessionId: string;
  speakers: SessionSpeakers;
  segments: readonly TranscriptSegment[];
  keySet: boolean;
  /** Plays the recording from a moment, when there is audio. */
  onPlay?: (channel: Channel, ms: number) => void;
  onChanged: () => void;
  /** Shown beside the names: grouping the voices again. */
  children?: React.ReactNode;
}

/** "Ana, Boro" → ["Ana", "Boro"]. */
function parseNames(input: string): string[] {
  return [...new Set(input.split(/[,\n]/).map((n) => n.trim().slice(0, 80)).filter((n) => n !== ""))].slice(0, 20);
}

/** Names for the numbered speakers. Claude can suggest some; a suggestion
 *  shows the line it rests on and counts only once the user accepts it. */
export function SpeakerNames({ sessionId, speakers, segments, keySet, onPlay, onChanged, children }: Props) {
  const names = speakerNames(speakers);
  const numbers = [...new Set(speakers.turns.map((t) => t.speaker))].sort((a, b) => a - b);
  const talk = useMemo(() => voiceTalk(speakers.turns), [speakers.turns]);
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

  const named = numbers.filter((n) => names.has(n)).length;

  return (
    <>
      <div className="doc who">
        <div className="who-head">
          <h2 id="who-h">Who is who?</h2>
          {named === numbers.length ? <span className="badge ok">Everybody has a name</span> : <span className="muted">{named} of {numbers.length} named</span>}
        </div>
        <p className="muted small">{onPlay ? "Press play to hear somebody, then type the name." : "Type a name for each voice."} Every line, the summary and the export use it.</p>
        {error && <p role="alert" className="notice warn">{error}</p>}
        <ul className="names" aria-labelledby="who-h">
          {numbers.map((n) => {
            const suggestion = suggestions?.find((s) => s.speaker === n);
            const match = names.has(n) ? undefined : matches.find((m) => m.speaker === n);
            const line = suggestion && segments.find((s) => s.id === suggestion.segmentId);
            const value = drafts[n] ?? names.get(n) ?? "";
            const changed = value.trim() !== (names.get(n) ?? "");
            const heard = talk.get(n);
            return (
              <li key={n} className={voiceClass(n)}>
                <form
                  className="name-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (changed) void rename(n, value);
                  }}
                >
                  {onPlay && heard && (
                    <button type="button" className="hear" aria-label={`Hear speaker ${n}`} onClick={() => onPlay(heard.longest.channel, heard.longest.startMs)}>
                      <PlayIcon size={13} />
                    </button>
                  )}
                  <input aria-label={`Name of speaker ${n}`} value={value} maxLength={80} placeholder={`Speaker ${n}`} onChange={(e) => setDrafts((d) => ({ ...d, [n]: e.target.value }))} />
                  {changed ? (
                    <button type="submit" className="primary">
                      Save
                    </button>
                  ) : (
                    <span className={`name-state ${names.has(n) ? "ok" : ""}`}>{names.has(n) ? "Named" : "No name"}</span>
                  )}
                  <span className="spacer" />
                  {heard && <span className="mono small muted">{formatDuration(heard.ms)}</span>}
                </form>
                {match && (
                  <div className="suggestion">
                    <span>
                      {match.confident ? "Sounds like" : "Might be"} <strong>{match.name}</strong>, from a voice you saved before
                    </span>
                    <button onClick={() => void rename(n, match.name)}>Accept</button>
                  </div>
                )}
                {suggestion && line && (
                  <div className="suggestion">
                    <span>
                      {suggestion.confident ? "Probably" : "Maybe"} <strong>{suggestion.name}</strong>, because of <q>{line.text}</q>
                    </span>
                    {onPlay && (
                      <button className="link" onClick={() => onPlay(line.channel, line.startMs)}>
                        Play {formatOffset(line.startMs)}
                      </button>
                    )}
                    <button onClick={() => void rename(n, suggestion.name)}>Accept</button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
      <aside className="side">
        {keySet && (
          <section className="panel stack" aria-labelledby="suggest-h">
            <h2 id="suggest-h">Suggest names</h2>
            <div className="field">
              <label htmlFor="who-was-there">Who was there?</label>
              <input id="who-was-there" value={expected} placeholder="Ana, Boro, …" onChange={(e) => setExpected(e.target.value)} />
            </div>
            <div className="buttons">
              <button disabled={busy} onClick={() => void suggest()}>
                {busy ? "Asking Claude…" : "Ask Claude"}
              </button>
            </div>
            <p className="muted small">{suggestions?.length === 0 ? "Nothing in the transcript shows who is who." : "Sends the transcript text to Claude. A name counts only when you accept it."}</p>
          </section>
        )}
        {children}
        {names.size > 0 && (
          <section className="panel stack" aria-labelledby="remember-h">
            <h2 id="remember-h">Remember the voices</h2>
            <p className="muted small">Next time Notetaker suggests these names by itself. The voices stay on this laptop, and you can forget them in Settings.</p>
            {remembered ? (
              <span className="badge ok" role="status">
                Voices remembered
              </span>
            ) : (
              <div className="buttons">
                <button onClick={() => void remember()}>Remember these voices</button>
              </div>
            )}
          </section>
        )}
      </aside>
    </>
  );
}
