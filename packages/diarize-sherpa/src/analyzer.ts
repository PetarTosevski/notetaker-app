import type { BlockVoices, VoiceAnalyzer } from "@notetaker/core";
import { WorkerReply, type WorkerRequest } from "./protocol.js";

/** A running voice worker, whatever kind of process it is. */
export interface VoiceWorker {
  post(request: WorkerRequest): void;
  onMessage(listener: (message: unknown) => void): void;
  onExit(listener: (code: number) => void): void;
  kill(): void;
}

/** VoiceAnalyzer over a worker process, so the app stays responsive and a
 *  crash in native code can't take a recording down with it. */
export class SherpaVoiceAnalyzer implements VoiceAnalyzer {
  readonly id = "sherpa-pyannote3-titanet-small";
  private nextId = 1;
  private exited: Error | undefined;
  private readonly waiting = new Map<number, { resolve: (v: BlockVoices) => void; reject: (e: Error) => void }>();

  constructor(private readonly worker: VoiceWorker) {
    worker.onMessage((raw) => {
      const reply = WorkerReply.parse(raw);
      const w = this.waiting.get(reply.id);
      this.waiting.delete(reply.id);
      if ("error" in reply) w?.reject(new Error(reply.error));
      else w?.resolve(reply.result);
    });
    worker.onExit((code) => {
      this.exited = new Error(`the voice worker exited with code ${code}`);
      for (const w of this.waiting.values()) w.reject(this.exited);
      this.waiting.clear();
    });
  }

  analyze(samples: Int16Array): Promise<BlockVoices> {
    if (this.exited) return Promise.reject(this.exited);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.worker.post({ id, samples: new Int16Array(samples) });
    });
  }

  close(): void {
    this.worker.kill();
  }
}
