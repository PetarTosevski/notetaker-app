import { formatDuration } from "@notetaker/core";
import type { TranscriptGap } from "@notetaker/protocol";
import { formatOffset } from "./transcript-state.js";

/** A stretch the live transcript missed, shown where the lines would be. */
export function GapLine({ gap, ended }: { gap: TranscriptGap; /** The session is over: the recording can be transcribed now. */ ended: boolean }) {
  return (
    <p className="line gap" role="note">
      <time>
        {formatOffset(gap.startMs)} to {formatOffset(gap.endMs)}
      </time>
      <span className="text">
        <strong>No live text for {formatDuration(gap.endMs - gap.startMs)}.</strong> The speech service couldn't be reached. The recording has this stretch: {ended ? "transcribe it again to fill it in." : "transcribe it after the session to fill it in."}
      </span>
    </p>
  );
}
