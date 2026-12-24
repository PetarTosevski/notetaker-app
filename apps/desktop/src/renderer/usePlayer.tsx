import type { Channel, RecordingPart, Session } from "@notetaker/protocol";
import { useEffect, useRef, useState } from "react";
import { recordingUrl } from "../shared/bridge.js";
import { channelLabel } from "./live-view.js";
import { nextPart, positionAt, sessionTime, type PlayPosition } from "./playback.js";
import { formatOffset } from "./transcript-state.js";

export interface Player {
  /** The session has audio to play. */
  available: boolean;
  /** Plays from a moment of the session. */
  playFrom(channel: Channel, ms: number): void;
  /** What is heard now, on the session's timeline. */
  now: { channel: Channel; ms: number } | undefined;
  /** The player bar; empty until something is played. */
  bar: React.ReactNode;
}

/** Plays a session's recording; continues with the next part by itself. */
export function usePlayer(session: Session | undefined): Player {
  const audio = useRef<HTMLAudioElement>(null);
  const [parts, setParts] = useState<RecordingPart[]>([]);
  const [target, setTarget] = useState<PlayPosition>();
  const [now, setNow] = useState<{ channel: Channel; ms: number }>();
  const sessionId = session?.id;

  useEffect(() => {
    setParts([]);
    setTarget(undefined);
    setNow(undefined);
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

  return {
    available: parts.some((p) => p.status === "ready"),
    playFrom: (channel, ms) => {
      const position = session && positionAt(session, parts, channel, ms);
      if (position) setTarget(position);
    },
    now,
    bar: session && target && (
      <div className="player" role="group" aria-label="Recording">
        <span className={`channel ${channelLabel(target.part.channel).className}`}>{channelLabel(target.part.channel).label}</span>
        <span className="mono small">{formatOffset(now?.ms ?? 0)}</span>
        <audio
          key={target.part.id}
          ref={audio}
          controls
          src={recordingUrl(session.id, target.part.id)}
          onTimeUpdate={(e) => setNow({ channel: target.part.channel, ms: sessionTime(session, { part: target.part, seconds: e.currentTarget.currentTime }) })}
          onEnded={() => {
            const next = nextPart(parts, target.part);
            if (next) setTarget({ part: next, seconds: 0 });
          }}
        />
      </div>
    ),
  };
}
