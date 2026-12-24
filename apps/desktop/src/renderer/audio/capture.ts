import { randomIds, systemClock } from "@notetaker/core";
import type { Channel, RecordingChunk } from "@notetaker/protocol";
import type { RecordingResult } from "../../shared/bridge.js";
import { ChunkSender } from "./chunk-sender.js";
import { capturePcm, type PcmCapture } from "./mic.js";

/** A crash loses at most this much. */
const CHUNK_MS = 5_000;
/** No audio for this long (a sleeping laptop, a hung device): start over. */
const STALLED_MS = 20_000;
const REOPEN_MS = 2_000;
const STOP_MS = 3_000;
const LEVEL_MS = 100;
const DRAIN_MS = 10_000;
const MIME = "audio/webm;codecs=opus";
/** Plenty for mono speech: about 20 MB an hour. */
const BITS_PER_SECOND = 48_000;

export interface CaptureOptions {
  sessionId: string;
  channel: Channel;
  open(): Promise<MediaStream>;
  send(chunk: RecordingChunk): Promise<RecordingResult>;
  /** false when the device stopped delivering audio, true when it is back. */
  onDevice(ok: boolean): void;
  /** false while audio can't be written to disk. */
  onSaving(ok: boolean): void;
  onSaved(bytes: number): void;
  /** Loudest sample since the last call, 0..1. */
  onLevel(peak: number): void;
  /** Live transcription: also deliver 16 kHz PCM. */
  onPcm?: (samples: Int16Array<ArrayBuffer>) => void;
}

export interface Capture {
  /** Ends the current file and releases the device. */
  pause(): Promise<void>;
  /** Opens the device again; keeps trying if that fails. */
  resume(): void;
  /** Resolves once all audio is saved (or it takes too long). */
  stop(): Promise<void>;
}

interface Part {
  end(): Promise<void>;
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Records one channel of a session as Opus/WebM and keeps it going: when
 * the device disappears or stalls it starts a new part as soon as it can.
 * Rejects only when the device can't be opened the first time.
 */
export async function startCapture(options: CaptureOptions): Promise<Capture> {
  const sender = new ChunkSender({ send: (c) => options.send(c), onSaving: (ok) => options.onSaving(ok), onSaved: (n) => options.onSaved(n), delay });
  let wanted = true;
  let deviceOk = true;
  let part: Part | undefined;
  /** Opening and ending run one after the other. */
  let queue: Promise<void> = Promise.resolve();
  const inOrder = (op: () => Promise<void>) => (queue = queue.then(op).catch((e: unknown) => console.warn("capture", e)));

  const setDevice = (ok: boolean) => {
    if (ok !== deviceOk) options.onDevice((deviceOk = ok));
  };
  const lost = (which: Part) => {
    void inOrder(async () => {
      if (part !== which) return;
      part = undefined;
      setDevice(false);
      await which.end();
      reopen();
    });
  };
  const reopen = () => {
    void inOrder(async () => {
      if (!wanted || part) return;
      try {
        part = await openPart(options, sender, lost);
        setDevice(true);
      } catch (e) {
        console.warn(`${options.channel}: can't open the device`, e);
        setDevice(false);
        setTimeout(reopen, REOPEN_MS);
      }
    });
  };
  const end = () => {
    wanted = false;
    return inOrder(async () => {
      const p = part;
      part = undefined;
      await p?.end();
    });
  };

  part = await openPart(options, sender, lost);
  return {
    pause: end,
    resume: () => {
      wanted = true;
      reopen();
    },
    stop: async () => {
      await end();
      await sender.drained(DRAIN_MS);
    },
  };
}

async function openPart(options: CaptureOptions, sender: ChunkSender, lost: (part: Part) => void): Promise<Part> {
  const stream = await options.open();
  const ctx = new AudioContext();
  let pcm: PcmCapture | undefined;
  const release = async () => {
    await pcm?.stop();
    stream.getTracks().forEach((t) => t.stop());
    await ctx.close();
  };
  try {
    if (options.onPcm) pcm = await capturePcm(stream, options.onPcm);

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 8192; // ~170 ms at 48 kHz: no gap between two readings
    ctx.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);

    const recorder = new MediaRecorder(stream, { mimeType: MIME, audioBitsPerSecond: BITS_PER_SECOND });
    const partId = randomIds.next("part");
    const startedAt = systemClock.now();
    let seq = 0;
    let lastDataAt = startedAt;
    const push = (blob: Blob | undefined, last: boolean) => {
      const n = seq++;
      sender.push(
        (async () => ({
          sessionId: options.sessionId,
          channel: options.channel,
          partId,
          seq: n,
          startedAt,
          data: blob ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array(),
          last,
        }))(),
      );
    };
    recorder.ondataavailable = (e) => {
      if (e.data.size === 0) return;
      lastDataAt = systemClock.now();
      push(e.data, false);
    };
    const stopped = new Promise<void>((resolve) => {
      recorder.onstop = () => {
        push(undefined, true);
        resolve();
      };
    });

    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let peak = 0;
      for (const s of samples) peak = Math.max(peak, Math.abs(s));
      options.onLevel(peak);
      if (systemClock.now() - lastDataAt > STALLED_MS) lost(part);
    }, LEVEL_MS);

    const part: Part = {
      end: async () => {
        clearInterval(timer);
        options.onLevel(0);
        if (recorder.state !== "inactive") recorder.stop();
        // A hung recorder must not block the next part.
        await Promise.race([stopped, delay(STOP_MS)]);
        await release();
      },
    };
    recorder.onerror = () => lost(part);
    stream.getAudioTracks()[0]!.onended = () => lost(part);
    recorder.start(CHUNK_MS);
    return part;
  } catch (e) {
    await release();
    throw e;
  }
}
