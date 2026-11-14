import { PcmFramer } from "./pcm.js";

export const CAPTURE_RATE = 16_000;
const FRAME_MS = 100;

export interface MicCapture {
  stop(): Promise<void>;
}

/**
 * Records the default microphone as 16 kHz mono PCM. Chromium resamples
 * the device to the AudioContext's rate, so no resampler is needed here.
 */
export async function startMic(onFrame: (samples: Int16Array<ArrayBuffer>) => void, processing = true): Promise<MicCapture> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: processing, noiseSuppression: processing, autoGainControl: processing },
    video: false,
  });
  return captureStream(stream, onFrame);
}

/**
 * Records what the computer plays (the other side of a video call) as
 * 16 kHz mono PCM. Main answers getDisplayMedia with Windows loopback
 * audio; the screen track it has to include is stopped at once.
 */
export async function startSystemAudio(onFrame: (samples: Int16Array<ArrayBuffer>) => void): Promise<MicCapture> {
  const stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
  for (const track of stream.getVideoTracks()) {
    track.stop();
    stream.removeTrack(track);
  }
  if (stream.getAudioTracks().length === 0) {
    throw new DOMException("No system audio track", "NotFoundError");
  }
  return captureStream(stream, onFrame);
}

async function captureStream(stream: MediaStream, onFrame: (samples: Int16Array<ArrayBuffer>) => void): Promise<MicCapture> {
  const ctx = new AudioContext({ sampleRate: CAPTURE_RATE });
  try {
    await ctx.audioWorklet.addModule(new URL("capture-worklet.js", document.baseURI).href);
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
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
      stream.getTracks().forEach((t) => t.stop());
      await ctx.close();
    },
  };
}
