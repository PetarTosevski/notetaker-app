import type { TranscribeRequest, TranscribeResult, WhisperTranscriber } from "./transcriber.js";

/** A transcriber with something to shut down behind it. */
export interface OpenTranscriber {
  transcriber: WhisperTranscriber;
  close(): void | Promise<void>;
}

/** Uses the fast engine until it fails, then the sure one for good: opened
 *  only then, and the clip that failed is done again on it. */
export class FallbackTranscriber implements WhisperTranscriber {
  private current: Promise<OpenTranscriber>;
  private fellBack = false;
  private closed = false;

  constructor(
    fast: () => Promise<OpenTranscriber>,
    private readonly sure: () => Promise<OpenTranscriber>,
    private readonly onFallback: (cause: unknown) => void,
  ) {
    this.current = fast().catch((e: unknown) => this.fallBack(e));
    this.current.catch(() => undefined); // reported by ready() and transcribe()
  }

  /** Resolves when an engine is up; rejects when neither starts. */
  async ready(): Promise<void> {
    await this.current;
  }

  async transcribe(req: TranscribeRequest): Promise<TranscribeResult> {
    const engine = await this.current;
    try {
      return await engine.transcriber.transcribe(req);
    } catch (e) {
      // Closing ends the clip in progress; that is no reason to start another engine.
      if (this.closed || this.fellBack) throw e;
      this.current = Promise.resolve(engine.close()).then(() => this.fallBack(e));
      return (await this.current).transcriber.transcribe(req);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const engine = await this.current.catch(() => undefined);
    await engine?.close();
  }

  private async fallBack(cause: unknown): Promise<OpenTranscriber> {
    if (this.closed) throw cause;
    this.fellBack = true;
    this.onFallback(cause);
    return this.sure();
  }
}
