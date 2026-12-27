import { cleanText, decodeWav, toWords, type TranscribeRequest, type TranscribeResult, type WhisperTranscriber } from "@notetaker/stt-whisper";
import { OpenVinoReply, type Heard, type OpenVinoRequest } from "./protocol.js";

/** A running OpenVINO worker, whatever kind of process it is. */
export interface OpenVinoWorker {
  post(request: OpenVinoRequest): void;
  onMessage(listener: (message: unknown) => void): void;
  onExit(listener: (code: number) => void): void;
  kill(): void;
}

/** WhisperTranscriber over a worker process: a crash in the graphics driver
 *  or in native code can't take the app down with it. */
export class OpenVinoTranscriber implements WhisperTranscriber {
  private nextId = 1;
  private exited: Error | undefined;
  private readonly waiting = new Map<number, { resolve: (h: Heard) => void; reject: (e: Error) => void }>();

  constructor(
    private readonly worker: OpenVinoWorker,
    /** A clip that takes longer counts as a hung GPU. */
    private readonly timeoutMs: number,
  ) {
    worker.onMessage((raw) => {
      const reply = OpenVinoReply.parse(raw);
      const w = this.waiting.get(reply.id);
      this.waiting.delete(reply.id);
      if ("error" in reply) w?.reject(new Error(reply.error));
      else w?.resolve(reply.result);
    });
    worker.onExit((code) => this.end(new Error(`the OpenVINO worker exited with code ${code}`)));
  }

  async transcribe(req: TranscribeRequest): Promise<TranscribeResult> {
    const samples = new Int16Array(decodeWav(req.wav).samples);
    const heard = await this.ask({ samples, language: req.language, ...(req.prompt !== undefined && { prompt: req.prompt }) });
    return { text: cleanText(heard.text), words: toWords(heard.words), language: req.language === "auto" ? undefined : req.language, languageProbabilities: undefined };
  }

  close(): void {
    this.worker.kill();
  }

  private ask(request: Omit<OpenVinoRequest, "id">): Promise<Heard> {
    if (this.exited) return Promise.reject(this.exited);
    const id = this.nextId++;
    return new Promise<Heard>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.end(new Error(`the OpenVINO worker didn't answer within ${this.timeoutMs} ms`));
        this.worker.kill();
      }, this.timeoutMs);
      const settle =
        <T>(done: (v: T) => void) =>
        (v: T) => {
          clearTimeout(timer);
          done(v);
        };
      this.waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.worker.post({ id, ...request });
    });
  }

  private end(error: Error): void {
    this.exited ??= error;
    for (const w of this.waiting.values()) w.reject(this.exited);
    this.waiting.clear();
  }
}
