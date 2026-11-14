import { mkdir, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { AudioChunk, Channel } from "@notetaker/protocol";

/** Receives a copy of the audio a session transcribes. */
export interface AudioTap {
  push(sessionId: string, chunk: AudioChunk): void;
  /** Finishes the files of the current session. Never rejects. */
  close(): Promise<void>;
}

const HEADER_BYTES = 44;

interface OpenFile {
  handle: FileHandle;
  dataBytes: number;
  sampleRate: number;
}

/**
 * Development aid (NOTETAKER_SAVE_AUDIO=1, unpackaged builds only): writes
 * each channel of a session to `<sessionsDir>/<id>/audio-<channel>.wav`,
 * exactly as Whisper received it, so a recording can be replayed against
 * different transcription settings. Off by default: these are recordings
 * of people (privacy rules in docs/best-practices.md). Writes run in order;
 * a failed write is logged and the session carries on.
 */
export class WavFileTap implements AudioTap {
  private sessionId: string | undefined;
  private readonly files = new Map<Channel, Promise<OpenFile>>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    /** Resolved at the first write (the app's data folder is known after ready). */
    private readonly sessionsDir: () => string,
    private readonly warn: (message: string) => void,
  ) {}

  push(sessionId: string, chunk: AudioChunk): void {
    if (sessionId !== this.sessionId) {
      void this.close();
      this.sessionId = sessionId;
    }
    // Copy now: the caller may reuse the buffer.
    const bytes = Buffer.from(new Uint8Array(chunk.samples.buffer, chunk.samples.byteOffset, chunk.samples.byteLength));
    const file = this.fileFor(sessionId, chunk.channel, chunk.sampleRate);
    this.run(async () => {
      const f = await file;
      await f.handle.write(bytes, 0, bytes.length, HEADER_BYTES + f.dataBytes);
      f.dataBytes += bytes.length;
    });
  }

  close(): Promise<void> {
    const files = [...this.files.values()];
    this.files.clear();
    this.sessionId = undefined;
    for (const file of files) {
      this.run(async () => {
        const f = await file;
        try {
          await f.handle.write(wavHeader(f.dataBytes, f.sampleRate), 0, HEADER_BYTES, 0);
        } finally {
          await f.handle.close();
        }
      });
    }
    return this.queue;
  }

  private fileFor(sessionId: string, channel: Channel, sampleRate: number): Promise<OpenFile> {
    let file = this.files.get(channel);
    if (!file) {
      const dir = join(this.sessionsDir(), sessionId);
      file = (async () => {
        await mkdir(dir, { recursive: true });
        const handle = await open(join(dir, `audio-${channel}.wav`), "w");
        await handle.write(wavHeader(0, sampleRate), 0, HEADER_BYTES, 0);
        return { handle, dataBytes: 0, sampleRate };
      })();
      // Keep a failed open from surfacing as an unhandled rejection; run() reports it.
      file.catch(() => undefined);
      this.files.set(channel, file);
    }
    return file;
  }

  private run(op: () => Promise<void>): void {
    this.queue = this.queue.then(op).catch((e: unknown) => {
      this.warn(`audio tap: ${e instanceof Error ? e.message : String(e)}`);
    });
  }
}

/** The 44-byte header of a 16-bit mono PCM WAV. */
export function wavHeader(dataBytes: number, sampleRate: number): Buffer {
  const b = Buffer.alloc(HEADER_BYTES);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + dataBytes, 4);
  b.write("WAVE", 8, "ascii");
  b.write("fmt ", 12, "ascii");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); // PCM
  b.writeUInt16LE(1, 22); // mono
  b.writeUInt32LE(sampleRate, 24);
  b.writeUInt32LE(sampleRate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36, "ascii");
  b.writeUInt32LE(dataBytes, 40);
  return b;
}
