import { PcmFramer } from "./pcm.js";

export const CAPTURE_RATE = 16_000;
const FRAME_MS = 100;

export interface PcmCapture {
  stop(): Promise<void>;
}

export interface Microphone {
  deviceId: string;
  label: string;
}

/** The microphones that are connected now. Chromium also lists "default"
 *  and "communications", which stand for one of the others. */
export async function listMicrophones(): Promise<Microphone[]> {
  // Absent where there is no audio at all (and in component tests).
  const media = navigator.mediaDevices as MediaDevices | undefined;
  if (!media) return [];
  const all = await media.enumerateDevices();
  return all
    .filter((d) => d.kind === "audioinput" && d.deviceId !== "" && d.deviceId !== "default" && d.deviceId !== "communications")
    .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Microphone ${i + 1}` }));
}

/** Calls back when a microphone is plugged in or taken out; returns the unsubscribe function. */
export function onMicrophonesChanged(listener: () => void): () => void {
  const media = navigator.mediaDevices as MediaDevices | undefined;
  if (!media) return () => undefined;
  media.addEventListener("devicechange", listener);
  return () => media.removeEventListener("devicechange", listener);
}

/**
 * Opens a microphone: the one with this id, or the computer's default
 * without one. A recording keeps the room as it sounds:
 * noise suppression is made for one person close to the mic and removes
 * people further away, and echo cancellation is only needed when a call
 * plays through the speakers. Auto gain stays on for quiet voices.
 */
export function openMic(processing: { echoCancellation: boolean; noiseSuppression: boolean; autoGainControl: boolean }, deviceId?: string): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, ...processing, ...(deviceId !== undefined && { deviceId: { exact: deviceId } }) }, video: false });
}

/**
 * Opens what the computer plays (the other side of a video call). Main
 * answers getDisplayMedia with Windows loopback audio; the screen track it
 * has to include is stopped at once.
 */
export async function openSystemAudio(): Promise<MediaStream> {
  const stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
  for (const track of stream.getVideoTracks()) {
    track.stop();
    stream.removeTrack(track);
  }
  if (stream.getAudioTracks().length === 0) {
    throw new DOMException("No system audio track", "NotFoundError");
  }
  return stream;
}

/** Turns a stream into 16 kHz mono PCM for live transcription. Chromium
 *  resamples to the AudioContext's rate. The stream stays open on stop. */
export async function capturePcm(stream: MediaStream, onFrame: (samples: Int16Array<ArrayBuffer>) => void): Promise<PcmCapture> {
  const ctx = new AudioContext({ sampleRate: CAPTURE_RATE });
  try {
    await ctx.audioWorklet.addModule(new URL("capture-worklet.js", document.baseURI).href);
  } catch (e) {
    await ctx.close();
    throw e;
  }
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "pcm-capture");
  // Connected to the output through a muted gain so the graph keeps
  // pulling the worklet, without playing the capture back.
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node).connect(mute).connect(ctx.destination);

  const framer = new PcmFramer((CAPTURE_RATE * FRAME_MS) / 1000, onFrame);
  node.port.onmessage = (e: MessageEvent<Float32Array>) => framer.push(e.data);

  return {
    async stop() {
      node.port.onmessage = null;
      framer.flush();
      source.disconnect();
      node.disconnect();
      await ctx.close();
    },
  };
}
