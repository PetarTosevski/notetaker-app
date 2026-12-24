import type { RecordingChunk } from "@notetaker/protocol";
import type { RecordingResult } from "../../shared/bridge.js";

const RETRY_MS = 2_000;
/** Answers that sending the same chunk again can't change. */
const PERMANENT = new Set<string>(["INPUT_INVALID", "SESSION_NOT_RECORDING"]);

export interface ChunkSenderDeps {
  send(chunk: RecordingChunk): Promise<RecordingResult>;
  /** false while chunks can't be saved, true once they can again. */
  onSaving(ok: boolean): void;
  /** Bytes saved so far, after each chunk. */
  onSaved(bytes: number): void;
  delay(ms: number): Promise<void>;
}

/**
 * Hands recorded chunks to the main process one at a time, in order. A
 * chunk that couldn't be written (full disk) is kept and sent again until
 * it is, so a short problem leaves no hole in the recording.
 */
export class ChunkSender {
  private queue: Promise<void> = Promise.resolve();
  private failing = false;
  private savedBytes = 0;

  constructor(private readonly deps: ChunkSenderDeps) {}

  push(chunk: Promise<RecordingChunk>): void {
    this.queue = this.queue.then(async () => this.deliver(await chunk)).catch((e: unknown) => {
      console.warn("a recording chunk was lost", e);
      this.report(false);
    });
  }

  /** Resolves when everything pushed so far is saved, or after `ms`. */
  async drained(ms: number): Promise<void> {
    await Promise.race([this.queue, this.deps.delay(ms)]);
  }

  private async deliver(chunk: RecordingChunk): Promise<void> {
    for (;;) {
      const result = await this.deps.send(chunk);
      if (result.ok) {
        this.savedBytes += chunk.data.length;
        this.deps.onSaved(this.savedBytes);
        this.report(true);
        return;
      }
      if (PERMANENT.has(result.code)) throw new Error(result.code);
      this.report(false);
      await this.deps.delay(RETRY_MS);
    }
  }

  private report(ok: boolean): void {
    if (this.failing === !ok) return;
    this.failing = !ok;
    this.deps.onSaving(ok);
  }
}
