import type { Channel, RecordingPart, Session } from "@notetaker/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { recordingUrl } from "../shared/bridge.js";
import { channelLabel } from "./live-view.js";
import { PauseIcon, PlayIcon } from "./icons.js";
import { nextPart, nextSpeed, positionAt, recordedMs, sessionTime, speakerAt, speedLabel, stripMarks, type PlayPosition } from "./playback.js";
import { speakerLabel, voiceClass } from "./session-view.js";
import { formatOffset } from "./transcript-state.js";

export interface Player {
  /** The session has audio to play. */
  available: boolean;
  /** How many audio files the recording is made of. */
  files: number;
  /** Plays from a moment of the session. */
  playFrom: (channel: Channel, ms: number) => void;
  /** What is heard now, on the session's timeline. */
  now: { channel: Channel; ms: number } | undefined;
  /** The player bar, pinned under the session; empty without audio. */
  bar: React.ReactNode;
}

/** What the bar can show besides the time, once it is known. */
export interface PlayerTrack {
  /** Who spoke when. */
  turns: readonly { channel: Channel; startMs: number; endMs: number; speaker: number }[];
  names: ReadonlyMap<number, string>;
  chapters: readonly { startMs: number }[];
}
const NO_TRACK: PlayerTrack = { turns: [], names: new Map(), chapters: [] };

/** Plays a session's recording; continues with the next part by itself. */
export function usePlayer(session: Session | undefined, track: PlayerTrack = NO_TRACK): Player {
  const audio = useRef<HTMLAudioElement>(null);
  const [parts, setParts] = useState<RecordingPart[]>([]);
  const [target, setTarget] = useState<PlayPosition>();
  const [now, setNow] = useState<{ channel: Channel; ms: number }>();
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  const sessionId = session?.id;

  useEffect(() => {
    setParts([]);
    setTarget(undefined);
    setNow(undefined);
    setPlaying(false);
    if (sessionId === undefined) return;
    let current = true;
    void window.notetaker.recordingParts(sessionId).then((r) => {
      if (current && r.ok) setParts(r.parts);
    });
    return () => {
      current = false;
    };
  }, [sessionId]);

  // Every new target seeks, also to the same place in the same part.
  useEffect(() => {
    const el = audio.current;
    if (!el || !target) return;
    el.currentTime = target.seconds;
    void el.play().catch((e: unknown) => console.warn("playback", e));
  }, [target]);

  // A new part is a new audio element, which starts at normal speed.
  useEffect(() => {
    if (audio.current) audio.current.playbackRate = rate;
  }, [rate, target]);

  const available = parts.some((p) => p.status === "ready");
  const playFrom = (channel: Channel, ms: number) => {
    const position = session && positionAt(session, parts, channel, ms);
    if (position) setTarget(position);
  };
  const total = session ? recordedMs(session, parts) : 0;
  /** The channel the bar plays: the one last heard, else the room. */
  const channel = target?.part.channel ?? (parts.some((p) => p.channel === "mic" && p.status === "ready") ? "mic" : (parts.find((p) => p.status === "ready")?.channel ?? "mic"));

  const { turns, names, chapters } = track;
  const marks = useMemo(() => stripMarks(turns, channel, total), [turns, channel, total]);
  const who = now && speakerAt(turns, now.channel, now.ms);

  function toggle() {
    const el = audio.current;
    if (!el || !target) return playFrom(channel, 0);
    if (el.paused) void el.play().catch((e: unknown) => console.warn("playback", e));
    else el.pause();
  }

  return {
    available,
    files: parts.length,
    playFrom,
    now,
    bar: session && available && (
      <div className="player" role="group" aria-label="Player">
        <button type="button" className="play" aria-label={playing ? "Pause" : "Play"} onClick={toggle}>
          {playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <span className="mono clock">
          {formatOffset(now?.ms ?? 0)} <span className="muted">/ {formatOffset(total)}</span>
        </span>
        {session.channels.length > 1 && <span className={`channel ${channelLabel(channel).className}`}>{channelLabel(channel).label}</span>}
        {who !== undefined && (
          <span className={`chip ${voiceClass(who)}`} aria-label={`Speaking: ${speakerLabel(who, names)}`}>
            {speakerLabel(who, names)}
          </span>
        )}
        <div className={`strip ${marks.length > 0 ? "voices" : ""}`}>
          {total > 0 && chapters.map((c) => <span key={c.startMs} className="tick" aria-hidden style={{ left: `${Math.min(100, (c.startMs / total) * 100)}%` }} />)}
          {marks.length > 0 && (
            <svg viewBox="0 0 1000 10" preserveAspectRatio="none" role="img" aria-label="Who spoke when, over the whole session">
              {marks.map((m) => (
                <rect key={m.x} x={m.x} y={0} width={m.width} height={10} className={voiceClass(m.speaker)} />
              ))}
            </svg>
          )}
        <input
          type="range"
          className="seek"
          aria-label="Position in the recording"
          aria-valuetext={formatOffset(now?.ms ?? 0)}
          min={0}
          max={Math.max(total, 1)}
          step={1000}
          value={Math.min(now?.ms ?? 0, total)}
          onChange={(e) => playFrom(channel, Number(e.target.value))}
        />
        </div>
        <button type="button" className="speed" aria-label={`Playback speed, ${speedLabel(rate)}`} onClick={() => setRate(nextSpeed(rate))}>
          {speedLabel(rate)}
        </button>
        {target && (
          <audio
            key={target.part.id}
            ref={audio}
            src={recordingUrl(session.id, target.part.id)}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onTimeUpdate={(e) => setNow({ channel: target.part.channel, ms: sessionTime(session, { part: target.part, seconds: e.currentTarget.currentTime }) })}
            onEnded={() => {
              const next = nextPart(parts, target.part);
              if (next) setTarget({ part: next, seconds: 0 });
            }}
          />
        )}
      </div>
    ),
  };
}
