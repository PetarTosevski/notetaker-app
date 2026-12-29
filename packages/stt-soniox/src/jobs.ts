import { NotetakerError, type JobLine, type JobTranscriber } from "@notetaker/core";
import { Created, Job, NO_CREDIT, SonioxClient, Transcript, type SonioxClientOptions } from "./client.js";
import { toSpeakerLines } from "./lines.js";
import { SONIOX_MODEL } from "./transcriber.js";

/** Soniox takes files of up to 300 minutes; a little is left for a file
 *  that is longer than its stored length says. */
export const SONIOX_JOB_MS = 295 * 60_000;

/** A job's name: the uploaded file and the transcription made from it. */
const NAME = /^([A-Za-z0-9_-]{1,100})\/([A-Za-z0-9_-]{1,100})$/;

/**
 * Transcribes a whole audio file as one job at Soniox, which also tells the
 * speakers apart. The file stays there until the result has been read and
 * `discard` is called, so a job can be asked about again after a restart.
 */
export class SonioxJobTranscriber implements JobTranscriber {
  readonly id = "soniox-whole";
  readonly model: string;
  readonly maxJobMs = SONIOX_JOB_MS;
  private readonly client: SonioxClient;

  constructor(o: SonioxClientOptions & { model?: string }) {
    this.model = o.model ?? SONIOX_MODEL;
    this.client = new SonioxClient(o);
  }

  async submit(audio: { file: Blob; name: string }, options: { languages: readonly string[]; glossary?: readonly string[] }): Promise<string> {
    const form = new FormData();
    form.append("file", audio.file, audio.name);
    const file = Created.parse(await this.client.call("POST", "/v1/files", form));
    try {
      const job = Created.parse(
        await this.client.call("POST", "/v1/transcriptions", {
          model: this.model,
          file_id: file.id,
          ...(options.languages.length > 0 && { language_hints: options.languages }),
          enable_language_identification: true,
          enable_speaker_diarization: true,
          ...(options.glossary?.length && { context: { terms: options.glossary } }),
        }),
      );
      return `${file.id}/${job.id}`;
    } catch (e) {
      // No job was made: the upload has no use there.
      await this.client.remove(`/v1/files/${file.id}`);
      throw e;
    }
  }

  async result(name: string): Promise<JobLine[] | undefined> {
    const { job } = parts(name);
    const state = Job.parse(await this.client.call("GET", `/v1/transcriptions/${job}`));
    // The reference names the state "error", the page on errors "failed".
    if (state.status === "error" || state.status === "failed") throw new NotetakerError(NO_CREDIT.test(state.error_type ?? "") ? "STT_NO_CREDIT" : "STT_JOB_FAILED");
    if (state.status !== "completed") return undefined;
    const { tokens } = Transcript.parse(await this.client.call("GET", `/v1/transcriptions/${job}/transcript`));
    return toSpeakerLines(tokens, Infinity);
  }

  async discard(name: string): Promise<void> {
    const { file, job } = parts(name);
    await this.client.remove(`/v1/transcriptions/${job}`, `/v1/files/${file}`);
  }

  /** Ends the request that is on its way; the job goes on at Soniox. */
  close(): Promise<void> {
    this.client.close();
    return Promise.resolve();
  }
}

function parts(name: string): { file: string; job: string } {
  const match = NAME.exec(name);
  if (!match) throw new Error("soniox: not the name of a job");
  return { file: match[1]!, job: match[2]! };
}
