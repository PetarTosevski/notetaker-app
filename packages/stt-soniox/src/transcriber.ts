import { BATCH_SAMPLE_RATE, NotetakerError, type BatchClip, type BatchTranscriber, type ClipLine } from "@notetaker/core";
import { z } from "zod";
import { SonioxToken, toLines } from "./lines.js";

/** The model for uploaded audio (docs.soniox.com/stt/models, 2026-12). */
export const SONIOX_MODEL = "stt-async-v6";
export const SONIOX_URL = "https://api.soniox.com";
/** Five minutes: it hears a sentence better with the talk around it, and a
 *  clip that fails costs little to send again. */
export const SONIOX_CLIP_MS = 300_000;

export interface SonioxOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  delay?: (ms: number) => Promise<void>;
  /** Between two looks at a job. */
  pollMs?: number;
  /** How long a job may be waited for, counted in the waits between looks. */
  timeoutMs?: number;
  warn?: (message: string) => void;
}

// What comes back over the network is checked before it is used (rule 6).
const Created = z.object({ id: z.string().min(1).max(200) });
const Job = z.object({ status: z.string(), error_type: z.string().nullish(), error_message: z.string().nullish() });
const Transcript = z.object({ tokens: z.array(SonioxToken) });
const Failure = z.object({ error_type: z.string().optional() });

const BUSY_WAITS_MS = [2_000, 5_000, 15_000];
const NO_CREDIT = /balance_exhausted|budget_exhausted/;

/**
 * Transcribes clips with Soniox's service for uploaded audio. The audio of
 * every clip is sent to Soniox; the uploaded file and the job are deleted
 * there as soon as the text is back, also when the clip failed.
 */
export class SonioxBatchTranscriber implements BatchTranscriber {
  readonly id = "soniox";
  readonly model: string;
  readonly maxClipMs = SONIOX_CLIP_MS;
  private readonly stop = new AbortController();
  private readonly fetch: typeof fetch;
  private readonly delay: (ms: number) => Promise<void>;

  constructor(private readonly o: SonioxOptions) {
    this.model = o.model ?? SONIOX_MODEL;
    this.fetch = o.fetch ?? fetch;
    this.delay = o.delay ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async transcribe(clip: BatchClip): Promise<ClipLine[]> {
    const clipMs = (clip.samples.length / BATCH_SAMPLE_RATE) * 1000;
    const form = new FormData();
    form.append("file", new Blob([wav(clip.samples)], { type: "audio/wav" }), "clip.wav");
    const file = Created.parse(await this.call("POST", "/v1/files", form));
    let jobId: string | undefined;
    try {
      const job = Created.parse(
        await this.call("POST", "/v1/transcriptions", {
          model: this.model,
          file_id: file.id,
          ...(clip.languages.length > 0 && { language_hints: clip.languages }),
          enable_language_identification: true,
          // Only to start a new line where another person starts talking.
          enable_speaker_diarization: true,
          ...(clip.glossary?.length && { context: { terms: clip.glossary } }),
        }),
      );
      jobId = job.id;
      await this.finished(job.id);
      const { tokens } = Transcript.parse(await this.call("GET", `/v1/transcriptions/${job.id}/transcript`));
      return toLines(tokens, clipMs);
    } finally {
      await this.remove(jobId === undefined ? [] : [`/v1/transcriptions/${jobId}`], `/v1/files/${file.id}`);
    }
  }

  /** Ends the clip that is on its way. */
  close(): Promise<void> {
    this.stop.abort();
    return Promise.resolve();
  }

  private async finished(jobId: string): Promise<void> {
    const pollMs = this.o.pollMs ?? 1_000;
    for (let waited = 0; ; waited += pollMs) {
      const job = Job.parse(await this.call("GET", `/v1/transcriptions/${jobId}`));
      if (job.status === "completed") return;
      // The reference names the state "error", the page on errors "failed".
      if (job.status === "error" || job.status === "failed") {
        if (NO_CREDIT.test(job.error_type ?? "")) throw new NotetakerError("STT_NO_CREDIT");
        throw new Error(`soniox: the job failed (${job.error_type ?? "unknown"})`);
      }
      if (waited >= (this.o.timeoutMs ?? 15 * 60_000)) throw new Error("soniox: the job took too long");
      await this.delay(pollMs);
      this.stop.signal.throwIfAborted();
    }
  }

  /** Deletes what was stored for a clip. Not stopped by close(): nothing
   *  should stay behind because the user pressed Stop. */
  private async remove(...paths: (string | string[])[]): Promise<void> {
    for (const path of paths.flat()) {
      try {
        await this.call("DELETE", path, undefined, AbortSignal.timeout(20_000));
      } catch (e) {
        this.o.warn?.(`soniox: ${path.split("/")[2] ?? "something"} could not be deleted there (${e instanceof Error ? e.message : String(e)}); Soniox removes it after 30 days`);
      }
    }
  }

  private async call(method: string, path: string, body?: FormData | object, signal: AbortSignal = this.stop.signal): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.fetch((this.o.baseUrl ?? SONIOX_URL) + path, {
        method,
        signal,
        headers: { authorization: `Bearer ${this.o.apiKey}`, ...(body && !(body instanceof FormData) && { "content-type": "application/json" }) },
        ...(body && { body: body instanceof FormData ? body : JSON.stringify(body) }),
      });
      if (response.ok) return response.status === 204 ? undefined : ((await response.json()) as unknown);
      const failure = Failure.safeParse(await response.json().catch(() => undefined));
      const type = failure.success ? (failure.data.error_type ?? "") : "";
      if (response.status === 401 || response.status === 403) throw new NotetakerError("STT_KEY_INVALID");
      if (response.status === 402) throw new NotetakerError("STT_NO_CREDIT");
      const wait = BUSY_WAITS_MS[attempt];
      if ((response.status === 429 || response.status === 503) && wait !== undefined) {
        await this.delay(wait);
        signal.throwIfAborted();
        continue;
      }
      // The type is one of Soniox's fixed words; its message is not repeated.
      throw new Error(`soniox: ${method} ${path.split("/").slice(0, 3).join("/")} answered ${response.status}${/^[a-z_]{1,60}$/.test(type) ? ` (${type})` : ""}`);
    }
  }
}

/** 16 kHz mono PCM as a WAV file. */
export function wav(samples: Int16Array): ArrayBuffer {
  const bytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + bytes);
  const view = new DataView(buffer);
  const ascii = (at: number, text: string) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, 36 + bytes, true);
  ascii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, BATCH_SAMPLE_RATE, true);
  view.setUint32(28, BATCH_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, bytes, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i]!, true);
  return buffer;
}
