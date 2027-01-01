import type { Channel } from "@notetaker/protocol";
import { channelLabel, levelPercent } from "./live-view.js";

export interface ChannelMeter {
  peak: number;
  savedBytes: number;
  /** The device delivers audio. */
  deviceOk: boolean;
  /** Nothing audible for a while. */
  silent: boolean;
}

export const NEW_METER: ChannelMeter = { peak: 0, savedBytes: 0, deviceOk: true, silent: false };

interface Props {
  channels: Channel[];
  meters: Partial<Record<Channel, ChannelMeter>>;
  paused: boolean;
}

/** The live screen of a session that is recorded now and transcribed later. */
export function RecordingPanel({ channels, meters, paused }: Props) {
  return (
    <div className="page">
      <div className="recording">
        <h1>{paused ? "Paused" : "Recording"}</h1>
        <p className="muted">{paused ? "The microphone is off until you resume." : "The audio is saved to this laptop every few seconds."}</p>
        {channels.map((channel) => {
          const meter = meters[channel] ?? NEW_METER;
          const { label, className } = channelLabel(channel);
          const percent = paused ? 0 : levelPercent(meter.peak);
          return (
            <section key={channel} className="panel">
              <div className="level-row">
                <span className={`channel ${className}`}>{label}</span>
                <div className="level" role="meter" aria-label={`${label} level`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                  <span style={{ width: `${percent}%` }} />
                </div>
                <span className="mono small muted">{(meter.savedBytes / 1_000_000).toFixed(1)} MB saved</span>
              </div>
              {!paused && !meter.deviceOk && <p role="alert" className="notice err">No audio is coming in. Trying again…</p>}
              {!paused && meter.deviceOk && meter.silent && channel === "mic" && (
                <p role="status" className="notice warn">Nothing is heard. Check that the microphone isn't muted and that Windows uses the right one.</p>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
