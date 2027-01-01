import type { Channel, RecordingPart, Session } from "@notetaker/protocol";
import { useEffect, useRef, useState } from "react";
import { recordingUrl } from "../shared/bridge.js";
import { channelLabel } from "./live-view.js";
import { PauseIcon, PlayIcon } from "./icons.js";
import { nextPart, positionAt, recordedMs, sessionTime, type PlayPosition } from "./playback.js";
import { formatOffset } from "./transcript-state.js";

export interface Player {
  /** The session has audio to play. */
  available: boolean;
  /** Plays from a moment of the session. */
  playFrom: (channel: Channel, ms: number) => void;
  /** What is heard now, on the session's timeline. */
  now: { channel: Channel; ms: number } | undefined;
  /** The player bar, pinned under the session; empty without audio. */
  bar: React.ReactNode;
}

/** Plays a session's recording; continues with the next part by itself. */
export function usePlayer(session: Session | undefined): Player {
  const audio = useRef<HTMLAudioElement>(null);
  const [parts, setParts] = useState<RecordingPart[]>([]);
  const [target, setTarget] = useState<PlayPosition>();
  const [now, setNow] = useState<{ channel: Channel; ms: number }>();
  const [playing, setPlaying] = useState(false);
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

  const available = parts.some((p) => p.status === "ready");
  const playFrom = (channel: Channel, ms: number) => {
    const position = session && positionAt(session, parts, channel, ms);
    if (position) setTarget(position);
  };
  const total = session ? recordedMs(session, parts) : 0;
  /** The channel the bar plays: the one last heard, else the room. */
  const channel = target?.part.channel ?? (parts.some((p) => p.channel === "mic" && p.status === "ready") ? "mic" : (parts.find((p) => p.status === "ready")?.channel ?? "mic"));

  function toggle() {
    const el = audio.current;
    if (!el || !target) return playFrom(channel, 0);
    if (el.paused) void el.play().catch((e: unknown) => console.warn("playback", e));
    else el.pause();
  }

  return {
    available,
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
