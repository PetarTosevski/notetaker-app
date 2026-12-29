import { BATCH_SAMPLE_RATE, NotetakerError, type BatchClip, type BatchTranscriber, type ClipLine } from "@notetaker/core";
import { Created, Job, NO_CREDIT, SonioxClient, Transcript, type SonioxClientOptions } from "./client.js";
import { toLines } from "./lines.js";

/** The model for uploaded audio (docs.soniox.com/stt/models, 2026-12). */
export const SONIOX_MODEL = "stt-async-v6";
/** Five minutes: it hears a sentence better with the talk around it, and a
 *  clip that fails costs little to send again. */
export const SONIOX_CLIP_MS = 300_000;

export interface SonioxOptions extends SonioxClientOptions {
  model?: string;
  /** Between two looks at a job. */
  pollMs?: number;
  /** How long a job may be waited for, counted in the waits between looks. */
  timeoutMs?: number;
}

/**
 * Transcribes clips with Soniox's service for uploaded audio. The audio of
 * every clip is sent to Soniox; the uploaded file and the job are deleted
 * there as soon as the text is back, also when the clip failed.
 */
export class SonioxBatchTranscriber implements BatchTranscriber {
  readonly id = "soniox";
  readonly model: string;
  readonly maxClipMs = SONIOX_CLIP_MS;
  private readonly client: SonioxClient;

  constructor(private readonly o: SonioxOptions) {
    this.model = o.model ?? SONIOX_MODEL;
    this.client = new SonioxClient(o);
  }

  async transcribe(clip: BatchClip): Promise<ClipLine[]> {
    const clipMs = (clip.samples.length / BATCH_SAMPLE_RATE) * 1000;
    const form = new FormData();
    form.append("file", new Blob([wav(clip.samples)], { type: "audio/wav" }), "clip.wav");
    const file = Created.parse(await this.client.call("POST", "/v1/files", form));
    let jobId: string | undefined;
    try {
      const job = Created.parse(
        await this.client.call("POST", "/v1/transcriptions", {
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
      const { tokens } = Transcript.parse(await this.client.call("GET", `/v1/transcriptions/${job.id}/transcript`));
      return toLines(tokens, clipMs);
    } finally {
      await this.client.remove(...(jobId === undefined ? [] : [`/v1/transcriptions/${jobId}`]), `/v1/files/${file.id}`);
    }
  }

  /** Ends the clip that is on its way. */
  close(): Promise<void> {
    this.client.close();
    return Promise.resolve();
  }

  private async finished(jobId: string): Promise<void> {
    const pollMs = this.o.pollMs ?? 1_000;
    for (let waited = 0; ; waited += pollMs) {
      const job = Job.parse(await this.client.call("GET", `/v1/transcriptions/${jobId}`));
      if (job.status === "completed") return;
      // The reference names the state "error", the page on errors "failed".
      if (job.status === "error" || job.status === "failed") {
        if (NO_CREDIT.test(job.error_type ?? "")) throw new NotetakerError("STT_NO_CREDIT");
        throw new Error(`soniox: the job failed (${job.error_type ?? "unknown"})`);
      }
      if (waited >= (this.o.timeoutMs ?? 15 * 60_000)) throw new Error("soniox: the job took too long");
      await this.client.wait(pollMs);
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
